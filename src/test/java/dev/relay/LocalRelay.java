package dev.relay;

import io.zonky.test.db.postgres.embedded.EmbeddedPostgres;
import java.io.IOException;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;

public class LocalRelay {
    static final String ALICE_PASSWORD = "alice-local-only";
    static final String BOB_PASSWORD = "bob-local-only";
    static final String SAM_PASSWORD = "sam-local-only";
    static final String EVE_PASSWORD = "eve-local-only";

    static EmbeddedPostgres database() throws IOException {
        return EmbeddedPostgres.builder().setServerConfig("listen_addresses", "127.0.0.1").start();
    }

    static ServletWebServerApplicationContext start(EmbeddedPostgres db, int port) {
        return start(db, port, null);
    }

    static ServletWebServerApplicationContext start(EmbeddedPostgres db, int port, String ownerPassword) {
        return start(db, port, ownerPassword, "");
    }

    static ServletWebServerApplicationContext start(EmbeddedPostgres db, int port, String ownerPassword,
                                                    String workerUrl) {
        var application = new SpringApplication(RelayApplication.class);
        if (ownerPassword != null) {
            application.setDefaultProperties(java.util.Map.of("relay.bootstrap.alice-password", ownerPassword));
        }
        return (ServletWebServerApplicationContext) application.run(
                "--relay.demo.enabled=" + (ownerPassword == null),
                "--relay.worker.url=" + workerUrl,
                "--server.address=127.0.0.1",
                "--server.port=" + port,
                "--relay.demo.alice-password=" + ALICE_PASSWORD,
                "--relay.demo.bob-password=" + BOB_PASSWORD,
                "--relay.demo.sam-password=" + SAM_PASSWORD,
                "--relay.demo.eve-password=" + EVE_PASSWORD,
                "--spring.datasource.url=jdbc:postgresql://127.0.0.1:" + db.getPort() + "/postgres",
                "--spring.datasource.username=postgres",
                "--spring.datasource.password=");
    }

    // IntelliJ demo launcher. The database is discarded when this process exits.
    public static void main(String[] args) throws IOException {
        start(database(), Integer.getInteger("relay.port", 18743));
    }
}
