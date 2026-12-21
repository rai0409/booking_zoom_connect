// Design fixture only. No product imports, provider, network, DB or delivery.
import test from "node:test";
import assert from "node:assert/strict";

function scenario(mode = "online") {
	const effects = [];
	let revision = 1, canceled = false, id;
	let phase = mode === "online" ? "pending" : "skip";
	const owner = "A/host1/3";
	function settle(meeting) {
		id = meeting;
		phase = canceled ? "delete" : revision > 1 ? "patch" : "ready";
	}
	return {
		effects,
		phase: () => phase,
		create(fault, binding = owner) {
			if (binding !== owner || phase !== "pending") return;
			phase = "sent";
			if (fault === "limited") {
				phase = "wait";
				return;
			}
			effects.push("POST");
			if (fault === "timeout" || fault === "db") phase = "unknown";
			else settle("12345678901");
		},
		retryAfter() {
			if (phase === "wait") phase = canceled ? "skip" : "pending";
		},
		reconcile(matches, binding = owner) {
			if (phase === "unknown" && binding === owner && matches.length === 1)
				settle(matches[0]);
		},
		move() {
			if (canceled) return;
			revision++;
			if (id) phase = "patch";
		},
		cancel() {
			canceled = true;
			revision++;
			if (id) phase = "delete";
			else if (phase !== "unknown") phase = "skip";
		},
		apply(version) {
			if (version !== revision || !id) return;
			if (phase === "patch") {
				effects.push("PATCH " + id);
				phase = "ready";
			} else if (phase === "delete") {
				effects.push("DELETE " + id);
				phase = "closed";
			}
		},
		canNotify: (version) => !canceled && phase === "ready" && revision === version,
	};
}

test("offline, foreign host, stale generation and early cancel emit nothing", () => {
	const local = scenario("offline"), a = scenario();
	local.create();
	a.create(null, "B/host1/3");
	a.create(null, "A/host1/2");
	a.cancel();
	a.create();
	assert.deepEqual([...local.effects, ...a.effects], []);
});
test("duplicates, reschedule order and cancellation fence delivery", () => {
	const a = scenario();
	a.create();
	a.create();
	assert(a.canNotify(1));
	a.move();
	a.move();
	a.apply(2);
	assert(!a.canNotify(1) && !a.canNotify(3));
	a.apply(3);
	assert(a.canNotify(3));
	a.cancel();
	a.apply(4);
	a.apply(4);
	assert(!a.canNotify(3));
	assert.deepEqual(a.effects, ["POST", "PATCH 12345678901", "DELETE 12345678901"]);
});
for (const fault of ["db","timeout"]) test(fault+" after dispatch requires reconciliation before delete",()=>{
	const a = scenario();
	a.create(fault);
	a.create();
	a.retryAfter();
	a.cancel();
	a.reconcile([]);
	a.reconcile(["1","2"]);
	a.reconcile(["3"],"B/host1/3");
	assert.equal(a.phase(),"unknown");
	a.reconcile(["12345678901"]);
	a.apply(2);
	assert.deepEqual(a.effects,["POST","DELETE 12345678901"]);
	assert(!a.canNotify(2));
});
test("confirmed non-execution waits for the retry window",()=>{
	const a=scenario();
	a.create("limited");
	a.create();
	assert.equal(a.phase(),"wait");
	a.retryAfter();
	a.create();
	assert.deepEqual(a.effects,["POST"]);
});
