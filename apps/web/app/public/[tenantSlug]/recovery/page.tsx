export default async function RecoveryResult({ searchParams }: { searchParams: Promise<{ status?: string }> }) {
  const { status } = await searchParams;
  return <main><h1>予約リンクの再発行</h1><p>{status === "accepted"
    ? "再発行できる予約には、登録済みのメールアドレスにリンクをお送りします。"
    : "時間をおいて、元のメールから再度お試しください。"}</p></main>;
}
