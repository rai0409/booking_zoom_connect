// Run against a built test checkout and a migrated, disposable Unix-socket Postgres.
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { spawn } = require("node:child_process");
const { createRequire } = require("node:module");
const path = require("node:path");

const env = process.env;
const db = new URL(env.DATABASE_URL);
if (
  db.hostname !== "localhost" ||
  !require("./test-socket.cjs")(db) ||
  env.NODE_ENV !== "test" ||
  env.GRAPH_MOCK !== "true" ||
  env.ZOOM_MOCK !== "true" ||
  env.APP_URL !== "http://127.0.0.1:18304" ||
  env.API_BASE_URL !== "http://127.0.0.1:18404"
)
  throw new Error("Dedicated test DB, mock providers and loopback origins required");
env.JWT_SECRET = randomUUID();
const apiRequire = createRequire(path.resolve("apps/api/package.json"));
const tools = createRequire(path.join(env.QA_TOOLS, "package.json"));
const { prisma } = apiRequire("./dist/prisma");
const { createApi } = apiRequire("./dist/server");
const { GraphMailSender } = apiRequire("./dist/mail/graph-mail-sender");
const { signBookingToken } = apiRequire("./dist/utils/jwt");
const { GraphClient } = apiRequire("./dist/clients/graph.client");
const chromium = tools("@sparticuz/chromium");
const playwright = tools("playwright-core");
const inbox = [];
GraphMailSender.prototype.send = async (message) => {
  inbox.push(message);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let api,
  web,
  browser,
  step = "setup",
  webLog = "";
const slug = "qa-" + randomUUID();
const base = env.APP_URL + "/public/" + slug;
const sensitive = new Set([env.JWT_SECRET]);
let apiLog = "";
for (const method of ["log", "warn", "error"]) {
  const original = console[method];
  console[method] = (...args) => {
    apiLog += args.filter((value) => typeof value === "string").join(" ") + "\n";
    original.apply(console, args);
  };
}
function invariant(condition, label) {
  assert.ok(condition, label);
}
function submit(data, route = "operate", origin = env.APP_URL, type = "application/x-www-form-urlencoded") {
  return fetch(base + "/" + route, {
    method: "POST",
    headers: { origin, "content-type": type },
    body: new URLSearchParams(data),
    redirect: "manual",
  });
}
async function snapshot(id) {
  const booking = await prisma.booking.findUniqueOrThrow({ where: { id }, include: { hold: true } });
  const receipts = await prisma.idempotencyKey.count({ where: { booking_id: id } });
  return JSON.stringify([booking, receipts, inbox.length]);
}
async function inspect(url, id, page) {
  const before = await snapshot(id);
  for (const method of ["GET", "HEAD", "GET"]) {
    const response = await fetch(url, {
      method,
      headers: { Purpose: "prefetch", "User-Agent": "QA link scanner" },
    });
    invariant(response.ok && response.headers.get("cache-control")?.includes("no-store"), "read cache policy");
    invariant(response.headers.get("referrer-policy") === "strict-origin", "referrer policy");
    await response.arrayBuffer();
  }
  await page.goto(url);
  await page.reload();
  invariant((await snapshot(id)) === before, "read changed booking, ticket, receipts or mailbox");
}
async function run() {
  const tenant = await prisma.tenant.create({
    data: {
      slug,
      name: "fixture",status:"active",
      public_booking_enabled: true,
      m365_tenant_id: "mock",
      public_business_hours: {
        weekly: { sat: { open: "09:00", close: "18:00" }, sun: { open: "09:00", close: "18:00" } },
      },
      salespersons: { create: { graph_user_id: "mock", display_name: "fixture", timezone: "Asia/Tokyo" } },
    },
  });
  const {application,digest}=apiRequire("./dist/services/graph-binding");
  const clientState=randomUUID(),subscriptionId=randomUUID();
  sensitive.add(clientState);
  const person=await prisma.salesperson.findFirstOrThrow({where:{tenant_id:tenant.id}});
  const sub=await prisma.graphSubscription.create({data:{
    tenant_id:tenant.id,salesperson_id:person.id,subscription_id:subscriptionId,resource:"users/mock/events",
    expires_at:new Date(Date.now()+3600000),directory:"mock",mailbox:"mock",application:application(),
    staff_epoch:0,tenant_epoch:0,state:"active",secret_hash:digest(clientState)
  }});
  api = await createApi();
  await api.listen(18404, "127.0.0.1");
  // A second OS process uses its own Nest application and Prisma connection pool.
  const peer=spawn(process.execPath,["-e",`
    require("./apps/api/dist/server").createApi().then(async app=>{
      await app.listen(0,"127.0.0.1");
      process.send(await app.getUrl());
    }).catch(()=>process.exit(1));
  `],{stdio:["ignore","ignore","ignore","ipc"]});
  try{
    const origin=await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error("Peer timeout")),12000);
      peer.once("message",address=>{clearTimeout(timer);resolve(address);});
      peer.once("exit",()=>{clearTimeout(timer);reject(new Error("Peer unavailable"));});
    });
    const start=new Date(new Date().setUTCHours(48,0,0,0));
    let results;
    await prisma.$transaction(async tx=>{
      await tx.$queryRaw`SELECT id FROM tenants WHERE id=${tenant.id}::uuid FOR UPDATE`;
      results=Promise.all([origin,env.API_BASE_URL].map(host=>fetch(host+"/v1/public/"+slug+"/holds",{
        method:"POST",headers:{"content-type":"application/json","idempotency-key":randomUUID()},
        body:JSON.stringify({start_at:start.toISOString(),end_at:new Date(+start+3600000).toISOString(),customer:{email:"peer@example.invalid"}})
      })));
      for(let i=0;i<100;i++){
        await tx.$executeRaw`SELECT pg_stat_clear_snapshot()`;
        const [row]=await tx.$queryRaw`SELECT count(*)::int n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND cardinality(pg_blocking_pids(pid))>0`;
        if(row.n>=2)return;
        await sleep(15);
      }
      throw new Error("Missing peer lock wait");
    });
    assert.deepEqual((await results).map(r=>r.status).sort(),[201,409]);
    invariant(await prisma.booking.count({where:{tenant_id:tenant.id,start_at_utc:start,status:"hold"}})===1,"peer hold");
    console.log("PASS two API processes, two lock waits, 201/409, one hold");
  }finally{peer.kill();}
  web = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", "18304"], {
    cwd: "apps/web",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...env, NODE_ENV: "production" },
  });
  for (const stream of [web.stdout, web.stderr])
    stream.on("data", (chunk) => {
      webLog += chunk;
    });
  for (let i = 0; i < 100; i++) {
    if (
      await fetch(env.APP_URL).then(
        () => true,
        () => false,
      )
    )
      break;
    await sleep(100);
  }
  browser = await playwright.chromium.launch({
    args: chromium.args.filter((arg) => arg !== "--single-process"),
    executablePath: await chromium.executablePath(),
    headless: true,
  });
  const context = await browser.newContext();
  const page = await context.newPage();
  for (const [width, mode] of [
    [375, "offline"],
    [1280, "online"],
  ]) {
    await page.setViewportSize({ width, height: 900 });
    page.setDefaultTimeout(9000);
    let badReferer = false;
    page.on("request", (request) => {
      if ((request.headers().referer || "").includes("?")) badReferer = true;
    });
    const email = mode + "-" + slug + "@example.invalid",
      name = "fixture-" + randomUUID(),
      notes = "note-" + randomUUID();
    for (const value of [name, email, notes]) sensitive.add(value);
    const date = new Date(Date.now() + (width===375?3:6) * 86400000 + 9 * 3600000).toISOString().slice(0, 10);
    step = "book " + width;
    const bad = await submit({ customer_email: email, customer_name: name, public_notes: notes }, "book");
    invariant(
      bad.status === 303 &&
        ![email, name, notes].some((s) => decodeURIComponent(bad.headers.get("location")).includes(s)),
      "PII in Location",
    );
    await page.goto(base + "?date=" + date);
    await page.locator("form[method=post] button[type=button]").first().click();
    await page.locator("[name=customer_email]").fill(email);
    await page.locator("[name=customer_name]").fill(name);
    await page.locator("[name=public_notes]").fill(notes);
    await page.locator("[name=booking_mode][value=" + mode + "]").check();
    await page.locator("form[method=post] button[type=submit]").click();
    await page.waitForURL((u) => u.searchParams.get("status") === "verification_sent");
    const record = await prisma.booking.findFirstOrThrow({ where: { tenant_id: tenant.id, customer: { email } } });
    const id = record.id;
    const row = () => prisma.booking.findUniqueOrThrow({ where: { id } });
    invariant(
      record.booking_mode === mode && record.salesperson_id && record.status === "pending_verify",
      "hold or assignment",
    );
    const verify = inbox
      .filter((m) => m.to === email)
      .at(-1)
      .body.match(/https?:\/\/\S+/)[0];
    const token = new URL(verify).searchParams.get("token");
    sensitive.add(token);
    step = "readonly confirm " + width;
    await inspect(verify, id, page);
    const confirm = { action: "confirm", token };
    invariant((await submit(confirm, "operate", "https://other.invalid")).status === 403, "foreign form origin");
    invariant((await submit(confirm, "operate", env.APP_URL, "text/plain")).status === 415, "form content type");
    const mails = inbox.length;
    step = "explicit confirm " + width;
    // Abort the outbound navigation before the request reaches the application, then retry.
    const disconnected = await page.context().newPage();
    await disconnected.goto(verify);
    await disconnected.route("**/operate", (route) => route.abort("failed"), { times: 1 });
    await Promise.all([
      disconnected.waitForEvent("requestfailed", { predicate: (r) => r.url().endsWith("/operate") }),
      disconnected.getByRole("button", { name: "予約を確定する" }).click({ noWaitAfter: true }),
    ]);
    invariant((await row()).status === "pending_verify", "network failure mutated state");
    await disconnected.close();
    step = "retry confirm " + width;
    await page.getByRole("button", { name: "予約を確定する" }).press("Enter");
    await page.waitForURL((u) => u.searchParams.get("status") === "success");
    invariant((await row()).status === "confirmed" && inbox.length === mails + 1, "confirmation delivery");
    step="graph consistency "+width;
    const beforeHook=await snapshot(id);
    const actual=await row(),resourceId=randomUUID();
    const original=GraphClient.prototype.getEvent;
    GraphClient.prototype.getEvent=async()=>({eventId:resourceId,startUtc:actual.start_at_utc.toISOString(),endUtc:actual.end_at_utc.toISOString()});
    try{
      const hook=await fetch(env.API_BASE_URL+"/v1/webhooks/graph",{method:"POST",headers:{"content-type":"application/json"},
        body:JSON.stringify({value:[{subscriptionId,clientState,tenantId:"mock",resource:sub.resource+"/"+resourceId,
        subscriptionExpirationDateTime:sub.expires_at.toISOString(),changeType:"updated"}]})});
      invariant(hook.status===202,"hook accepted");
      let processed=false;
      for(let i=0;i<80;i++){
        processed=!!await prisma.webhookJob.findFirst({where:{binding_id:sub.id,resource_id:resourceId,status:"done"}});
        if(processed)break;
        await sleep(100);
      }
      invariant(processed && beforeHook===await snapshot(id) && await prisma.auditLog.count({where:{
        tenant_id:tenant.id,target_id:id,action:"calendar_review_required"}})===1,"hook review only");
      console.log("PASS Graph review at width "+width);
    }finally{GraphClient.prototype.getEvent=original;}
    step = "back navigation " + width;
    await page.goBack({waitUntil:"commit"});
    await page.waitForURL(u=>u.pathname.endsWith("/confirm") && u.searchParams.has("token"));
    await page.locator("main h1").waitFor();
    invariant(inbox.length === mails + 1 && (await row()).status === "confirmed", "history replay");
    invariant(
      (await Promise.all([submit(confirm), submit(confirm)])).every((r) => r.status === 303) &&
        inbox.length === mails + 1,
      "repeat confirm",
    );
    step = "legacy recovery " + width;
    const legacy = signBookingToken({
      booking_id: id,
      tenant_id: tenant.id,
      purpose: "cancel",
      jti: randomUUID(),
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const legacyUrl = new URL(base + "/cancel");
    legacyUrl.search = new URLSearchParams({ booking_id: id, token: legacy });
    sensitive.add(legacy);
    await inspect(legacyUrl.href, id, page);
    await page.getByRole("button", { name: "旧メールの予約リンクを再発行する" }).click();
    await page.waitForURL((u) => u.searchParams.get("status") === "accepted");
    const replacement = inbox.at(-1);
    invariant(replacement.to === email && inbox.length === mails + 2, "recovery recipient/count");
    const [move, cancel] = replacement.body.match(/https?:\/\/\S+/g).map((s) => new URL(s));
    sensitive.add(move.searchParams.get("token"));
    sensitive.add(cancel.searchParams.get("token"));
    step = "invalid / expired " + width;
    const invalid = new URL(cancel);
    invalid.searchParams.set("token", "invalid");
    await inspect(invalid.href, id, page);
    invariant(await page.getByText("リンクが無効です。", { exact: false }).isVisible(), "invalid UI");
    const expired = new URL(cancel);
    expired.searchParams.set(
      "token",
      signBookingToken({
        booking_id: id,
        tenant_id: tenant.id,
        purpose: "cancel",
        generation: id,
        jti: randomUUID(),
        exp: Math.floor(Date.now() / 1000) - 2,
      }),
    );
    await inspect(expired.href, id, page);
    invariant(await page.getByText("有効期限または受付期限", { exact: false }).isVisible(), "expired UI");
    step = "reschedule " + width;
    move.searchParams.set("date", date);
    await page.goto(move.href);
    // Reserve a displayed destination through the actual API after rendering.
    const taken = page.locator("input[name=slot_choice]").first();
    await taken.check();
    const [start_at,end_at]=(await taken.inputValue()).split("|");
    const prior=await snapshot(id);
    const conflict=await fetch(env.API_BASE_URL+"/v1/public/"+slug+"/holds",{
      method:"POST",headers:{"content-type":"application/json","idempotency-key":randomUUID()},
      body:JSON.stringify({start_at,end_at,customer:{email:"taken@example.invalid"}})
    });
    invariant(conflict.status===201,"reserve stale destination");
    await page.getByRole("button",{name:"この枠へ変更する"}).click();
    await page.waitForURL(u=>u.searchParams.get("error")==="slot_unavailable");
    invariant((await page.locator("main [role=alert]").innerText()).includes("空き枠") && prior===await snapshot(id),"conflict preserves booking");
    await page.goto(move.href);
    const choice = page.locator("input[name=slot_choice]").last();
    const [start] = (await choice.inputValue()).split("|");
    const previous = (await row()).start_at_utc.toISOString();
    invariant(previous !== new Date(start).toISOString(), "different destination required");
    await choice.check();
    await page.getByRole("button", { name: "この枠へ変更する" }).click();
    await page.waitForURL((u) => u.searchParams.get("status") === "reschedule_success");
    invariant(await page.getByRole("heading", { name: "日程変更が完了しました" }).isVisible(), "success UI");
    invariant((await row()).start_at_utc.toISOString() === new Date(start).toISOString(), "reschedule DB");
    const failed = await submit({
      action: "reschedule",
      booking_id: id,
      token: "invalid",
      attempt: "move:" + randomUUID(),
      slot_choice: (await row()).start_at_utc.toISOString() + "|" + (await row()).end_at_utc.toISOString(),
    });
    invariant(
      failed.status === 303 &&
        new URL(failed.headers.get("location")).searchParams.get("status") === "reschedule_error",
      "failure indicated success",
    );
    await page.goto(failed.headers.get("location"));
    invariant(
      (await page.locator("main").getByRole("alert").isVisible()) &&
        (await row()).start_at_utc.toISOString() === new Date(start).toISOString(),
      "failure UI and DB",
    );
    step = "cancel " + width;
    await inspect(cancel.href, id, page);
    const cancelForm = { action: "cancel", booking_id: id, token: cancel.searchParams.get("token") };
    await page.getByRole("button", { name: "予約を取り消す" }).dblclick();
    await page.waitForURL((u) => u.searchParams.get("status") === "success");
    invariant(await page.getByRole("heading", { name: "予約を取り消しました" }).isVisible(), "cancel result UI");
    invariant((await row()).status === "canceled", "cancel DB");
    await submit(cancelForm);
    invariant(
      (await prisma.idempotencyKey.count({ where: { booking_id: id, scope: "cancel" } })) === 1,
      "double cancel",
    );
    await page.goto(cancel.href);
    invariant(await page.getByText("取消済み", { exact: false }).isVisible(), "already canceled");
    step="race "+width;
    const raceDate = new Date(Date.now()+(width===375?4:5)*86400000+9*3600000).toISOString().slice(0,10);
    const url=base+"?date="+raceDate;
    const other=await browser.newPage({viewport:{width,height:900}});
    const pages=[page,other];
    const form="form[method=post] ";
    await Promise.all(pages.map(async(p,i)=>{
      await p.goto(url);
      await p.locator(form+"button[type=button]").first().click();
      await p.locator("[name=customer_email]").fill("race"+i+"@example.invalid");
      await p.locator("[name=customer_name]").fill(name);
      await p.locator("[name=booking_mode][value="+mode+"]").check();
    }));
    const before=inbox.length;
    await Promise.all(pages.map(p=>p.locator(form+"button[type=submit]").click()));
    const loser=pages.find(p=>p.url().includes("slot_unavailable"));
    invariant(loser && inbox.length===before+1 && (await loser.locator("body").innerText()).includes("空き枠を再取得"),"one winner");
    const dayStart=new Date(raceDate+"T09:00:00+09:00");
    invariant(await prisma.booking.count({where:{tenant_id:tenant.id,start_at_utc:dayStart,status:"pending_verify"}})===1,"one DB hold");
    await loser.goto(url);
    await loser.locator(form+"button[type=button]").first().waitFor();
    invariant(await loser.locator(form+"button[type=button]").count()===7,"refresh excludes adjacent buffer");
    const busy=GraphClient.prototype.getBusySlots;
    GraphClient.prototype.getBusySlots=async()=>{throw new Error("offline");};
    try{
      await loser.goto(url);
      await loser.getByText("一時的に処理できません",{exact:false}).first().waitFor({timeout:5000});
    }finally{GraphClient.prototype.getBusySlots=busy;}
    await other.close();
    invariant(!badReferer, "sensitive Referer");
    console.log("PASS public actions at width " + width);
  }
  invariant(
    [...sensitive].every((value) => !webLog.includes(value) && !apiLog.includes(value)),
    "sensitive runtime log",
  );
}
run()
  .catch((error) => {
    console.error(
      "FAIL " +
        step +
        " (" +
        error.name +
        ") " +
        (String(error.stack).match(/test-public-booking-actions\.cjs:\d+/)?.[0] || "") +
        " " +
        (String(error.message).match(/net::[A-Z_]+/)?.[0] || ""),
    );
    process.exitCode = 1;
  })
  .finally(async () => {
    await browser?.close();
    web?.kill();
    await api?.close();
    await prisma.$disconnect();
    process.exit(process.exitCode || 0);
  });
