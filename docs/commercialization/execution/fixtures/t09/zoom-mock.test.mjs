import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fixture, challenge, redirect as uri } from "./zoom-mock.mjs";
function connect(f, host = "A1", options) {
  const state = randomUUID();
  const c = f.consent(host, state, options);
  assert.ok(c.state === state);
  return f.exchange({code: c.code, uri});
}
test("two accounts with two hosts each", () => {
  const f = fixture();
  for (const h of ["A1","A2","B1","B2"]) {
    const me = f.me(connect(f,h).access_token);
    assert.ok(me.id === h && me.account_id === h[0]);
  }
  assert.equal(f.counts().identified, 4);
});
test("single-use code and fixed redirect", () => {
  const f = fixture();
  const {code} = f.consent("A1", randomUUID());
  assert.equal(f.exchange({code,uri}).status,200);
  assert.equal(f.exchange({code,uri}).status,400);
  assert.equal(f.exchange({...f.consent("A2",randomUUID()),uri:uri+"/other"}).status,400);
});
test("optional public client S256 scenario", () => {
  const f = fixture(), verifier = randomUUID()+randomUUID();
  const grant = () => f.consent("A1",randomUUID(),{proof:challenge(verifier)});
  assert.equal(f.exchange({...grant(),uri,verifier:"wrong"}).status,400);
  assert.equal(f.exchange({...grant(),uri,verifier}).status,200);
});
test("missing permission", () => {
  const f = fixture();
  assert.equal(f.me(connect(f,"B2",{scope:""}).access_token).status,403);
});
test("simulated token deadlines", async () => {
  let now=0;
  const f = fixture(()=>now), t=connect(f);
  now=3600000;
  assert.equal(f.me(t.access_token).status,401);
  now=90*86400000;
  assert.equal((await f.rotate(t.refresh_token)).status,400);
});
test("rotation before response, duplicate fails during pause", async () => {
  const f=fixture(), t=connect(f);
  const gate=Promise.withResolvers();
  const first=f.rotate(t.refresh_token,{afterIssue:()=>gate.promise});
  assert.equal((await f.rotate(t.refresh_token)).status,400);
  gate.resolve();
  assert.equal((await first).status,200);
  assert.equal(f.counts().refreshed,1);
});
test("lost response after remote success",async()=>{
  const f=fixture(),t=connect(f);
  await assert.rejects(f.rotate(t.refresh_token,{fault:"lost"}),/mock_response_lost/);
  assert.equal(f.counts().refreshed,1);
  assert.equal((await f.rotate(t.refresh_token)).status,400);
});
test("pre-issue faults and failed revoke",async()=>{
  const f=fixture(),t=connect(f);
  assert.equal((await f.rotate(t.refresh_token,{fault:"limited"})).status,429);
  assert.equal((await f.rotate(t.refresh_token,{fault:"unavailable"})).status,503);
  assert.equal(f.revoke(t.access_token,true).status,503);
  assert.equal(f.counts().refreshed,0);
});
test("broad revocation scenario affects same host only",()=>{
  const f=fixture(),a=connect(f),other=connect(f),b=connect(f,"B1");
  assert.equal(f.revoke(a.access_token).status,200);
  assert.equal(f.me(other.access_token).status,401);
  assert.equal(f.me(b.access_token).status,200);
});
