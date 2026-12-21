// Only owned, private socket directories under a local test root.
const { realpathSync, statSync } = require("node:fs");
module.exports = function testSocket(url) {
	const hosts = url.searchParams.getAll("host");
	if (hosts.length !== 1 || !hosts[0].startsWith("/")) return false;
	const dir = realpathSync.native(hosts[0]);
	// Inspect the directory last. A socket as the last stat breaks subsequent
	// pnpm symlink resolution on the pinned Node runtime.
	const socket = statSync(dir + "/.s.PGSQL." + (url.port || "5432"));
	const info = statSync(dir);
	return (
		(dir.startsWith("/tmp/") || /\/artifacts\/[^/]+\/sock$/.test(dir)) &&
		info.isDirectory() &&
		info.uid === process.getuid() &&
		!(info.mode & 0o077) &&
		socket.isSocket()
	);
};
