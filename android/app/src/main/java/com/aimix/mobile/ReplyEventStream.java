package com.aimix.mobile;

import java.io.IOException;
import java.io.Reader;

/** Bounded SSE reader: no full history, dynamic retry values, or unbounded lines. */
final class ReplyEventStream {
    interface Listener { boolean frame(String event, String id, String data) throws Exception; }
    private ReplyEventStream() { }
    static void read(Reader input, Listener listener) throws Exception {
        String event = "", id = "";
        StringBuilder line = new StringBuilder(), data = new StringBuilder();
        int frameBytes = 0;
        boolean afterCr = false;
        for (;;) {
            int value = input.read();
            if (value == -1) return; // A truncated frame must not be delivered.
            if (value == 0) throw new IOException("INVALID_NOTIFICATION_STREAM");
            if (value == '\n' && afterCr) { afterCr = false; continue; }
            afterCr = value == '\r';
            if (value != '\r' && value != '\n') {
                if (line.length() >= ReplyNotificationPolicy.MAX_LINE) throw new IOException("NOTIFICATION_LINE_TOO_LARGE");
                line.append((char) value); continue;
            }
            String text = line.toString(); line.setLength(0);
            if (text.isEmpty()) {
                if (!event.isEmpty() && !listener.frame(event, id, data.toString())) return;
                event = ""; id = ""; data.setLength(0); frameBytes = 0; continue;
            }
            if (text.charAt(0) == ':') continue;
            frameBytes += text.length();
            if (frameBytes > ReplyNotificationPolicy.MAX_FRAME) throw new IOException("NOTIFICATION_FRAME_TOO_LARGE");
            int colon = text.indexOf(':');
            String field = colon < 0 ? text : text.substring(0, colon);
            String fieldValue = colon < 0 ? "" : text.substring(colon + 1);
            if (fieldValue.startsWith(" ")) fieldValue = fieldValue.substring(1);
            if ("event".equals(field)) event = fieldValue;
            else if ("id".equals(field)) id = fieldValue;
            else if ("data".equals(field)) { if (data.length() > 0) data.append('\n'); data.append(fieldValue); }
        }
    }
}
