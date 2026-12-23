package com.localdrop.host;

import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.Enumeration;
import java.util.List;
import java.util.Locale;

public final class NetworkUtils {

    public static final class NetworkAddr {
        public final String iface;
        public final String ip;
        public final boolean isPreferred;
        public final boolean isCellularOrVpn;

        public NetworkAddr(String iface, String ip, boolean isPreferred, boolean isCellularOrVpn) {
            this.iface = iface;
            this.ip = ip;
            this.isPreferred = isPreferred;
            this.isCellularOrVpn = isCellularOrVpn;
        }
    }

    private NetworkUtils() {}

    public static List<NetworkAddr> getNetworkAddresses() {
        List<NetworkAddr> lanAddrs = new ArrayList<>();
        List<NetworkAddr> otherAddrs = new ArrayList<>();
        try {
            Enumeration<NetworkInterface> interfaces = NetworkInterface.getNetworkInterfaces();
            if (interfaces == null) return lanAddrs;
            while (interfaces.hasMoreElements()) {
                NetworkInterface nif = interfaces.nextElement();
                if (nif.isLoopback() || !nif.isUp()) continue;
                String name = nif.getName() != null ? nif.getName() : "unknown";
                String lower = name.toLowerCase(Locale.ROOT);

                boolean isCellularOrVpn = lower.startsWith("rmnet")
                        || lower.startsWith("ccmni")
                        || lower.startsWith("pdp")
                        || lower.startsWith("wwan")
                        || lower.startsWith("tun")
                        || lower.startsWith("tap")
                        || lower.startsWith("ppp")
                        || lower.startsWith("clat")
                        || lower.startsWith("v4-")
                        || lower.startsWith("dummy")
                        || lower.startsWith("sit");

                Enumeration<InetAddress> addrs = nif.getInetAddresses();
                while (addrs.hasMoreElements()) {
                    InetAddress addr = addrs.nextElement();
                    if (addr instanceof Inet4Address && !addr.isLoopbackAddress()) {
                        String ip = addr.getHostAddress();
                        if (ip == null) continue;
                        boolean preferred = !isCellularOrVpn && (lower.contains("ap")
                                || lower.contains("wlan")
                                || lower.contains("swlan")
                                || ip.startsWith("192.168."));
                        NetworkAddr item = new NetworkAddr(name, ip, preferred, isCellularOrVpn);
                        if (isCellularOrVpn) {
                            otherAddrs.add(item);
                        } else {
                            lanAddrs.add(item);
                        }
                    }
                }
            }
        } catch (Exception ignored) {
        }

        Comparator<NetworkAddr> byScore = new Comparator<NetworkAddr>() {
            @Override
            public int compare(NetworkAddr a, NetworkAddr b) {
                return Integer.compare(score(b), score(a));
            }

            private int score(NetworkAddr n) {
                if (n.isCellularOrVpn) return -100;
                String lower = n.iface.toLowerCase(Locale.ROOT);
                int s = 0;
                if (n.ip.startsWith("192.168.43.")) s += 20;
                else if (n.ip.startsWith("192.168.")) s += 12;
                else if (n.ip.startsWith("172.")) s += 6;
                if (lower.contains("ap") || lower.contains("softap")) s += 15;
                if (lower.contains("swlan")) s += 12;
                if (lower.contains("wlan")) s += 10;
                if (n.isPreferred) s += 5;
                return s;
            }
        };

        Collections.sort(lanAddrs, byScore);
        if (!lanAddrs.isEmpty()) {
            return lanAddrs;
        }
        Collections.sort(otherAddrs, byScore);
        return otherAddrs;
    }

    public static String getPrimaryIp() {
        List<NetworkAddr> addrs = getNetworkAddresses();
        return addrs.isEmpty() ? "127.0.0.1" : addrs.get(0).ip;
    }
}
