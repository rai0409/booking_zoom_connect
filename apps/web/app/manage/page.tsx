"use client";
import { useEffect, useRef, useState } from "react";
import "./manage.css";
type Tenant = { id: string; name: string; slug: string };
type Me = {
	organizations: { tenant: Tenant; role: string }[];
	selected: string | null;
	canCreate: boolean;
};
type Board = {
	tenant: Tenant;
	role: string;
	members: { userId: string; user: { email: string }; role: string }[];
	invitations: { id: string; email: string }[];
	staff: { id: string; display_name: string; canViewZoom: boolean }[];
	bookings: { id: string; status: string; start_at_utc: string }[];
};
async function request(path: string, data?: object) {
	const r = await fetch("/manage/api/" + path, {
		cache: "no-store",
		...(data
			? {
					method: "POST",
					headers: { "Content-Type": "application/json", "X-Manage": "1" },
					body: JSON.stringify(data),
				}
			: {}),
	});
	if (!r.ok) throw r.status;
	return r.json();
}
export default function Manage() {
	const [me, setMe] = useState<Me | null>(null),
		[board, setBoard] = useState<Board | null>(null),
		[message, setMessage] = useState(""),
		[busy, setBusy] = useState(true);
	const pending = useRef(false);
	async function run(op = "", data: Record<string, string> = {}) {
		if (pending.current) return;
		pending.current = true;
		setBusy(true);
		setMessage("");
		try {
			if (op === "login") {
				location.assign((await request("login", {})).url);
				return;
			}
			if (op === "logout") {
				await request("logout", {});
				setBoard(null);
				setMe(null);
				location.replace("/manage");
				return;
			}
			if (op) await request("command", { op, ...data });
			const profile: Me = await request("me");
			setMe(profile);
			setBoard(null);
			if (profile.selected)
				setBoard(
					await request("command", {
						op: "dashboard",
						tenantId: profile.selected,
					}),
				);
			if (!op && location.search === "?error=zoom")
				setMessage(
					"Zoom接続に失敗しました。本人の所属と接続許可を確認してください。",
				);
			if (op)
				setMessage(
					op === "invite" ? "招待を送信しました。" : "操作が完了しました。",
				);
		} catch (status) {
			if (status === 401 || status === 403) {
				setMe(null);
				setBoard(null);
			}
			setMessage(
				status === 401 && !op
					? location.search
						? "ログインできませんでした。再試行してください。"
						: ""
					: status === 401
						? "セッションが終了しました。再ログインしてください。"
						: status === 403
							? "操作する権限がないか、招待が無効です。"
							: status === 409
								? "識別子の重複、または最後の所有者を変更する操作です。"
								: "処理できませんでした。入力と接続を確認してください。",
			);
		} finally {
			pending.current = false;
			setBusy(false);
		}
	}
	useEffect(() => {
		void run();
		const refresh = (e: PageTransitionEvent) => {
			if (e.persisted) location.reload();
		};
		window.addEventListener("pageshow", refresh);
		return () => window.removeEventListener("pageshow", refresh);
	}, []);
	const tenantId = board?.tenant.id || "";
	function form(
		op: string,
		scoped = false,
		extra: Record<string, string> = {},
	) {
		return (e: React.FormEvent<HTMLFormElement>) => {
			e.preventDefault();
			const values = Object.fromEntries(
				new FormData(e.currentTarget),
			) as Record<string, string>;
			e.currentTarget.reset();
			void run(op, { ...values, ...(scoped ? { tenantId } : {}), ...extra });
		};
	}
	return (
		<main className="management" lang="ja">
			<header>
				<h1>予約管理</h1>
				{me && (
					<button disabled={busy} onClick={() => run("logout")}>
						ログアウト
					</button>
				)}
			</header>
			<p role="status">{busy ? "確認中…" : message}</p>
			<fieldset disabled={busy}>
				{!me ? (
					<section>
						<h2>契約者ログイン</h2>
						<button onClick={() => run("login")}>ログイン</button>
					</section>
				) : (
					<>
						<section>
							<h2>組織を選択</h2>
							{me.organizations.map(({ tenant, role }) => (
								<button
									key={tenant.id}
									aria-pressed={tenant.id === me.selected}
									onClick={() => run("select", { tenantId: tenant.id })}
								>
									{tenant.name} ・ {role}
								</button>
							))}
							{me.canCreate && (
								<form onSubmit={form("create")}>
									<label>
										組織名
										<input name="name" required maxLength={80} />
									</label>
									<label>
										識別子（英小文字・数字・ハイフン）
										<input
											name="slug"
											pattern="[a-z0-9][a-z0-9\-]{2,48}"
											required
										/>
									</label>
									<button>組織を作成</button>
								</form>
							)}
							<form onSubmit={form("accept")}>
								<label>
									招待コード
									<input
										name="code"
										type="password"
										autoComplete="off"
										required
									/>
								</label>
								<button>招待を受諾</button>
							</form>
						</section>
						{board && (
							<>
								<section>
									<h2>{board.tenant.name}</h2>
									<p>
										{board.tenant.slug} ・ {board.role}
									</p>
									{board.role !== "MEMBER" && (
										<>
											<form onSubmit={form("rename", true)}>
												<label>
													新しい組織名
													<input name="name" required maxLength={80} />
												</label>
												<button>名称を変更</button>
											</form>
											<h3>最近の予約（最大50件・日本時間）</h3>
											{board.bookings.map((b) => (
												<p key={b.id}>
													{new Date(b.start_at_utc).toLocaleString("ja-JP", {
														timeZone: "Asia/Tokyo",
													})}{" "}
													・ {b.status}
												</p>
											))}
										</>
									)}
									<h3>担当者</h3>
									{board.staff.map((s) => (
										<div key={s.id}>
											<p>{s.display_name}</p>
											{s.canViewZoom && (
												<ZoomPanel board={board} staff={s.id} />
											)}
										</div>
									))}
								</section>
								<section>
									<h2>メンバー</h2>
									{board.members.map((m) => (
										<div key={m.userId}>
											<p>
												{m.user.email} ・ {m.role}
											</p>
											{board.role === "OWNER" && (
												<form
													onSubmit={form("role", true, { userId: m.userId })}
												>
													<select
														aria-label="変更後の権限"
														defaultValue={m.role}
													>
														<option>MEMBER</option>
														<option>ADMIN</option>
														<option>OWNER</option>
													</select>
													<button>権限を変更</button>
													<button
														type="button"
														onClick={() => {
															if (confirm("所属を解除しますか？"))
																void run("remove", {
																	tenantId,
																	userId: m.userId,
																});
														}}
													>
														所属解除
													</button>
												</form>
											)}
										</div>
									))}
								</section>
								{board.role !== "MEMBER" && (
									<section>
										<h2>メンバー招待</h2>
										<form onSubmit={form("invite", true)}>
											<label>
												招待先メール
												<input name="email" type="email" required />
											</label>
											<select name="role" aria-label="招待時の権限">
												<option>MEMBER</option>
												{board.role === "OWNER" && <option>ADMIN</option>}
											</select>
											<button>招待を送信</button>
										</form>
										<p>同じ宛先への再送で以前のコードは失効します。</p>
										{board.invitations.map((i) => (
											<p key={i.id}>
												{i.email}{" "}
												<button
													onClick={() => run("revoke", { tenantId, id: i.id })}
												>
													招待取消
												</button>
											</p>
										))}
									</section>
								)}
							</>
						)}
					</>
				)}
			</fieldset>
		</main>
	);
}

function ZoomPanel({ board, staff }: { board: Board; staff: string }) {
	const [row, set] = useState<{
		status: string;
		mine: boolean;
		generation: number;
		host?: string;
		connectionId?: string;
		evidenceId?: string;
	}>();
	const [message, show] = useState("");
	const [busy, wait] = useState(false);
	async function send(op: string, userId?: string) {
		wait(true);
		try {
			const args = { tenant: board.tenant.id, staff };
			const r = await request("zoom", {
				...args,
				op,
				userId,
				generation: row?.generation,
				connectionId: row?.connectionId,
				evidenceId: row?.evidenceId,
			});
			if (r.url) {
				location.assign(r.url);
				return;
			}
			set(
				op === "status" ? r : await request("zoom", { ...args, op: "status" }),
			);
			show("");
		} catch {
			set(undefined);
			show("接続を確認できません。再読み込みしてください。");
		} finally {
			wait(false);
		}
	}
	return (
		<fieldset disabled={busy}>
			<legend>Zoom（自動会議発行は未提供）</legend>
			<button onClick={() => send("status")}>接続状態を確認</button>
			<p role="status">
				{message || row?.status} {row?.host && "識別値 " + row.host}
			</p>
			{row?.status === "SUSPENDED" && (
				<p>
					利用停止中です。組織の所有者が失効通知と鍵の状態を確認してください。
				</p>
			)}
			{row && (
				<>
					{board.role === "OWNER" && (
						<>
							{[
								"未設定",
								"DISCONNECTED",
								"PENDING",
								"REAUTH_REQUIRED",
							].includes(row.status) && (
								<form
									onSubmit={(e) => {
										e.preventDefault();
										send(
											"approve",
											String(new FormData(e.currentTarget).get("person")),
										);
									}}
								>
									<select aria-label="担当者本人" name="person" required>
										<option value="">本人を選択</option>
										{board.members.map((m) => (
											<option key={m.userId} value={m.userId}>
												{m.user.email}
											</option>
										))}
									</select>
									<button>接続を許可</button>
								</form>
							)}
							{row.status === "REVIEW" && (
								<button onClick={() => send("activate")}>
									本人を確認して有効化
								</button>
							)}
							{row.status === "REVOKE_PENDING" ? (
								row.evidenceId ? (
									<button onClick={() => send("confirmRevocation")}>
										失効証跡を確認して解除を完了
									</button>
								) : (
									<p>外部失効未確認。照合が終わるまで再接続できません。</p>
								)
							) : (
								row.generation &&
								row.status !== "DISCONNECTED" && (
									<button onClick={() => send("disconnect")}>接続解除</button>
								)
							)}
						</>
					)}
					{row.mine && ["PENDING", "REAUTH_REQUIRED"].includes(row.status) && (
						<button onClick={() => send("start")}>
							本人として接続・再認可
						</button>
					)}
				</>
			)}
		</fieldset>
	);
}
