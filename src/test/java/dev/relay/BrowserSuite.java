package dev.relay;

import java.util.concurrent.TimeUnit;

/** Run the browser tests with a dedicated database and release both processes on failure. */
public final class BrowserSuite {
    public static void main(String[] args) throws Exception {
        boolean guests = Boolean.getBoolean("relay.guests");
        String script = guests ? "test:guests" : "test:browser";
        try (var db = LocalRelay.database();
             var app = guests ? LocalRelay.startGuests(db, 0, System.getProperty("relay.worker", "")) : LocalRelay.start(db, 0)) {
            var command = System.getProperty("os.name").startsWith("Windows")
                    ? new ProcessBuilder("cmd.exe", "/d", "/c", "npm.cmd run " + script)
                    : new ProcessBuilder("npm", "run", script);
            command.environment().put("BASE_URL", "http://127.0.0.1:" + app.getWebServer().getPort() + "/");
            var child = command.inheritIO().start();
            if (!child.waitFor(10, TimeUnit.MINUTES)) {
                child.descendants().forEach(ProcessHandle::destroy);
                child.destroy();
                throw new IllegalStateException("Browser suite exceeded 10 minutes");
            }
            if (child.exitValue() != 0) throw new IllegalStateException("Browser suite failed");
        }
    }
}
