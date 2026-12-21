import { serverOrigin } from "../../server-origin";
import { RecoveryForm } from "./RecoveryForm";
import { ActionForm } from "./ActionForm";
import { messageFromErrorCode } from "./errors";
import { readSearchParam } from "./helpers";

type Action = "confirm" | "cancel";
export type LinkPageProps = {
  params: Promise<{ tenantSlug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export async function preview(slug: string, action: Action | "reschedule", token: string, id: string) {
  if (!token || token.length > 2048 || (action !== "confirm" && !id)) return { state: "invalid" };
  const query = new URLSearchParams({ action });
  if (action !== "confirm") {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) return { state: "invalid" };
    query.set("id", id);
  }
  try {
    const response = await fetch(
      `${serverOrigin("API_BASE_URL")}/v1/public/${encodeURIComponent(slug)}/link-preview?${query}`,
      {
        cache: "no-store",
        headers: { Authorization: "Bearer " + token },
      },
    );
    if (!response.ok) return { state: response.status === 404 ? "invalid" : "unavailable" };
    return (await response.json()) as { state: string; start?: string; mode?: string };
  } catch {
    return { state: "unavailable" };
  }
}

export function LinkNotice({ state, slug, token }: { state: string; slug: string; token: string }) {
  return (
    <section>
      <p role="status">
        {state === "expired"
          ? "リンクの有効期限または受付期限を過ぎました。予約先にお問い合わせください。"
          : state === "legacy"
            ? "このリンクは更新が必要です。登録メールに新しいリンクを依頼できます。"
            : state === "unavailable"
              ? "一時的に確認できません。時間をおいてもう一度お試しください。"
              : "リンクが無効です。最新のメールをご確認ください。"}
      </p>
      {state === "legacy" && <RecoveryForm slug={slug} token={token} />}
    </section>
  );
}

export async function LinkAction({ action, params, searchParams }: LinkPageProps & { action: Action }) {
  const [{ tenantSlug: slug }, query] = await Promise.all([params, searchParams]);
  const token = readSearchParam(query.token),
    id = readSearchParam(query.booking_id);
  const base = `/public/${encodeURIComponent(slug)}`;
  const label = action === "confirm" ? "予約を確定する" : "予約を取り消す";
  const past = action === "confirm" ? "予約を確定しました" : "予約を取り消しました";
  const status = readSearchParam(query.status);
  const info = status ? null : await preview(slug, action, token, id);
  return (
    <main className="mx-auto max-w-2xl space-y-4 px-4 py-10">
      <h1>{status === "success" ? past : action === "confirm" ? "予約の確定" : "予約の取消"}</h1>
      {status && status !== "success" && (
        <p role="alert">{messageFromErrorCode(status, action)} 元のメールから再度お試しください。</p>
      )}
      {info?.state === "ready" && (
        <ActionForm action={base + "/operate"} label={label}>
          <input type="hidden" name="action" value={action} />
          <input type="hidden" name="token" value={token} />
          {action === "cancel" && <input type="hidden" name="booking_id" value={id} />}
          <p>
            {new Intl.DateTimeFormat("ja-JP", {
              dateStyle: "long",
              timeStyle: "short",
              timeZone: "Asia/Tokyo",
            }).format(new Date(info.start!))}
            （日本時間） · {info.mode === "offline" ? "対面" : "オンライン"}
          </p>
        </ActionForm>
      )}
      {info?.state === "completed" && <p>この予約はすでに{action === "confirm" ? "確定" : "取消"}済みです。</p>}
      {info && !["ready", "completed"].includes(info.state) && (
        <LinkNotice state={info.state} slug={slug} token={token} />
      )}
      <a href={base}>予約ページへ戻る</a>
    </main>
  );
}
