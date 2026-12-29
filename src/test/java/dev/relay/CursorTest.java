package dev.relay;

import com.fasterxml.jackson.databind.ObjectMapper;
import dev.relay.CursorState.Cursor;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;

import static org.assertj.core.api.Assertions.assertThat;

class CursorTest {
    private static final long SECOND = TimeUnit.SECONDS.toNanos(1);
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String MOVE = """
            {"type":"cursor","anchor":"AQ_f","head":"Ag-2"}""";
    private static final String BLUR = """
            {"type":"cursor","anchor":null,"head":null}""";
    private final Cursor expected = new Cursor("sam", "AQ_f", "Ag-2");
    private final CursorState cursor = new CursorState("sam");
    private final UUID room = UUID.randomUUID();

    @Test
    void forgedIdentityWrongShapesAndTrailingJsonCannotReplaceAnAuthenticatedPosition() {
        assertThat(cursor.receive(JSON, MOVE, 0)).isTrue();
        long now = 0;
        for (String invalid : List.of(
                MOVE.replace("}", ",\"username\":\"alice\"}"),
                MOVE.replace("}", ",\"document\":\"other\"}"),
                MOVE.replace("cursor", "state"),
                MOVE.replace("AQ_f", "A".repeat(513)),
                MOVE.replace("AQ_f", "!"),
                MOVE.replace("\"Ag-2\"", "null"),
                MOVE.replace("\"AQ_f\"", "5"),
                MOVE.replace("}", ",\"head\":\"duplicate\"}"),
                MOVE + "{}", "", "{", "null")) {
            now += SECOND;
            assertThat(cursor.receive(JSON, invalid, now)).as(invalid).isFalse();
            assertThat(cursor.current("editor", now)).isEqualTo(expected);
        }
        assertThat(cursor.receive(JSON, BLUR, now)).isTrue();
        assertThat(cursor.current("editor", now)).isNull();
    }

    @Test
    void burstIsBoundedAndDowngradingAnEditorErasesEvenAnUnexpiredPosition() {
        for (int i = 0; i < 8; i++) {
            assertThat(cursor.receive(JSON, MOVE.replace("AQ_f", Integer.toString(i)), 0)).isTrue();
        }
        assertThat(cursor.receive(JSON, MOVE, 0)).isFalse();
        assertThat(cursor.current("editor", 0).anchor()).isEqualTo("7");
        assertThat(cursor.receive(JSON, MOVE, SECOND)).isTrue();
        assertThat(cursor.current("viewer", SECOND)).isNull();
        assertThat(cursor.current("owner", SECOND)).isNull();
    }

    @Test
    void samePositionKeepaliveExtendsTheLeaseWithoutBroadcasting() {
        assertThat(cursor.receive(JSON, MOVE, 0)).isTrue();
        assertThat(cursor.receive(JSON, MOVE, 5 * SECOND)).isFalse();
        assertThat(cursor.expire(15 * SECOND)).isFalse();
        assertThat(cursor.current("editor", 19 * SECOND)).isEqualTo(expected);
        assertThat(cursor.expire(20 * SECOND)).isTrue();
        assertThat(cursor.current("editor", 20 * SECOND)).isNull();
    }

    @Test
    void replicasCoalesceMotionIgnoreSelfAndRenewOnlyTheirOwnDocument() throws Exception {
        var wakes = new ArrayList<UUID>();
        var sender = new CursorRelay(UUID.randomUUID(), wakes::add);
        var receiver = new CursorRelay(UUID.randomUUID(), wakes::add);
        sender.update(room, List.of(new Cursor("sam", "1", "2")));
        sender.update(room, List.of(expected));
        byte[] first = JSON.writeValueAsBytes(sender.poll(0));
        sender.receive(JSON, first, 0);
        assertThat(sender.remote(room)).isEmpty();
        assertThat(wakes).isEmpty();
        receiver.receive(JSON, first, 0);
        assertThat(wakes).containsExactly(room);
        assertThat(receiver.remote(room)).containsExactly(expected);
        assertThat(receiver.remote(UUID.randomUUID())).isEmpty();
        assertThat(sender.poll(SECOND)).isNull();
        receiver.receive(JSON, JSON.writeValueAsBytes(sender.poll(2 * SECOND)), 2 * SECOND);
        assertThat(wakes).containsExactly(room);
        receiver.poll(7 * SECOND);
        assertThat(receiver.remote(room)).containsExactly(expected);
        receiver.poll(8 * SECOND);
        assertThat(receiver.remote(room)).isEmpty();
        assertThat(wakes).containsExactly(room, room);
        sender.update(room, List.of());
        assertThat(sender.poll(9 * SECOND).rooms()).isEmpty();
        assertThat(sender.poll(12 * SECOND)).isNull();
    }
}
