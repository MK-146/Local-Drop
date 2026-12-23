package com.localdrop.host;

import java.net.URI;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Turns a scanned QR code or a typed address into a link to a LocalDrop host on this network. */
public final class HostAddress {

    private static final Pattern IPV4 = Pattern.compile("(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})");

    private HostAddress() {}

    /** The link to open, or null when this is not an address on the local network. */
    public static String toUrl(String input) {
        String s = input == null ? "" : input.trim();
        if (s.isEmpty()) return null;
        if (!s.contains("://")) s = "http://" + s;
        try {
            URI uri = new URI(s);
            if (!"http".equalsIgnoreCase(uri.getScheme()) || uri.getHost() == null || uri.getUserInfo() != null) return null;
            if (!isLocal(uri.getHost())) return null;
            int port = uri.getPort() < 0 ? 5050 : uri.getPort();
            String path = uri.getRawPath() == null || uri.getRawPath().isEmpty() ? "/" : uri.getRawPath();
            return "http://" + uri.getHost() + ":" + port + path
                    + (uri.getRawQuery() != null ? "?" + uri.getRawQuery() : "")
                    + (uri.getRawFragment() != null ? "#" + uri.getRawFragment() : "");
        } catch (Exception e) {
            return null;
        }
    }

    private static boolean isLocal(String host) {
        Matcher m = IPV4.matcher(host);
        if (!m.matches()) {
            String h = host.toLowerCase(Locale.ROOT);
            return h.equals("localhost") || h.endsWith(".local") || !h.contains(".");
        }
        int a = Integer.parseInt(m.group(1));
        int b = Integer.parseInt(m.group(2));
        return a == 10 || a == 127 || (a == 172 && b >= 16 && b <= 31) || (a == 192 && b == 168)
                || (a == 169 && b == 254) || (a == 100 && b >= 64 && b <= 127);
    }
}
