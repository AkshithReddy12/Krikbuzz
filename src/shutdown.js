// Lets requests in progress finish, then ends the process. A silent connection never ends by itself,
// so after waitMs we stop anyway: longer than any request takes, and well before Render's 30 s kill.
export function finishAndExit(server, { waitMs = 10_000, exit = () => process.exit(0) } = {}) {
  server.close(exit);
  setTimeout(exit, waitMs).unref();
}
