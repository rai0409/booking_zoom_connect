import { createIdempotencyKey } from "./helpers";
import { ActionForm } from "./ActionForm";

export function RecoveryForm({ slug, token }: { slug: string; token: string }) {
  return (
    <ActionForm action={`/public/${encodeURIComponent(slug)}/operate`} label="旧メールの予約リンクを再発行する">
      <input type="hidden" name="attempt" value={createIdempotencyKey("recover")} />
      <input type="hidden" name="action" value="recover" />
      <input type="hidden" name="token" value={token} />
    </ActionForm>
  );
}
