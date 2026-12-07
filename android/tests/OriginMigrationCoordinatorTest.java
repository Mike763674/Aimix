package com.aimix.mobile;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

/** Real state transitions with a fake process-global worker setting. */
public final class OriginMigrationCoordinatorTest {
    private static int checks;
    private static void check(boolean value) { if (!value) throw new AssertionError("coordinator check " + (checks + 1)); checks++; }
    private static final class Network implements OriginMigrationCoordinator.Network {
        boolean value, failEnable;
        int reads;
        final List<Boolean> writes = new ArrayList<>();
        Network(boolean initial) { value = initial; }
        public boolean blocked() { reads++; return value; }
        public void block(boolean next) {
            writes.add(next); value = next;
            if (next && failEnable) { failEnable = false; throw new IllegalStateException("synthetic partially applied enable"); }
        }
    }

    public static void main(String[] ignored) {
        {
            Network network = new Network(false); OriginMigrationCoordinator gate = new OriginMigrationCoordinator(network);
            List<String> results = new ArrayList<>();
            OriginMigrationCoordinator.Ticket a = gate.join(ok -> { check(!network.value); results.add("a:" + ok); });
            OriginMigrationCoordinator.Ticket b = gate.join(ok -> { check(!network.value); results.add("b:" + ok); });
            check(a.isLeader()); check(!b.isLeader()); check(network.value); check(network.reads == 1);
            check(network.writes.equals(Arrays.asList(true)));
            b.complete(true); check(results.isEmpty()); check(network.value);
            a.complete(true);
            check(results.equals(Arrays.asList("a:true", "b:true"))); check(network.writes.equals(Arrays.asList(true, false)));
            a.complete(false); a.cancel(); b.cancel(); b.complete(false);
            check(!network.value); check(network.writes.size() == 2); check(results.size() == 2);
        }
        {
            Network network = new Network(false); OriginMigrationCoordinator gate = new OriginMigrationCoordinator(network);
            List<String> results = new ArrayList<>();
            OriginMigrationCoordinator.Ticket a = gate.join(ok -> results.add("a:" + ok));
            OriginMigrationCoordinator.Ticket b = gate.join(ok -> results.add("b:" + ok));
            b.cancel(); b.cancel(); check(network.value); check(results.isEmpty());
            a.complete(true); check(!network.value); check(results.equals(Arrays.asList("a:true")));
        }
        {
            Network network = new Network(false); OriginMigrationCoordinator gate = new OriginMigrationCoordinator(network);
            List<Boolean> results = new ArrayList<>();
            OriginMigrationCoordinator.Ticket a = gate.join(results::add), b = gate.join(results::add);
            a.cancel(); check(!network.value); check(results.equals(Arrays.asList(false, false)));
            b.cancel(); a.complete(true); check(network.writes.size() == 2);
            OriginMigrationCoordinator.Ticket later = gate.join(results::add);
            check(!later.isLeader()); check(results.equals(Arrays.asList(false, false, false)));
            check(network.reads == 1); check(network.writes.size() == 2);
        }
        {
            Network network = new Network(true); OriginMigrationCoordinator gate = new OriginMigrationCoordinator(network);
            OriginMigrationCoordinator.Ticket a = gate.join(ok -> check(network.value)), b = gate.join(ok -> check(network.value));
            b.cancel(); a.complete(false); a.cancel();
            check(network.value); check(network.reads == 1); check(!network.writes.contains(false));
        }
        {
            Network network = new Network(false); OriginMigrationCoordinator gate = new OriginMigrationCoordinator(network);
            List<String> results = new ArrayList<>();
            OriginMigrationCoordinator.Ticket a = gate.join(ok -> {
                check(!network.value); results.add("leader");
                OriginMigrationCoordinator.Ticket nested = gate.join(again -> { check(again); check(!network.value); results.add("reentrant"); });
                check(!nested.isLeader()); nested.cancel();
            });
            gate.join(ok -> results.add("follower")); a.complete(true);
            check(results.equals(Arrays.asList("leader", "reentrant", "follower"))); check(network.reads == 1); check(network.writes.size() == 2);
        }
        {
            Network network = new Network(false); network.failEnable = true;
            OriginMigrationCoordinator gate = new OriginMigrationCoordinator(network); List<Boolean> results = new ArrayList<>();
            OriginMigrationCoordinator.Ticket failed = gate.join(results::add);
            check(!failed.isLeader()); check(!network.value); check(results.equals(Arrays.asList(false)));
            check(network.writes.equals(Arrays.asList(true, false))); failed.cancel();
            gate.join(results::add); check(network.writes.size() == 2); check(results.equals(Arrays.asList(false, false)));
        }
        {
            Network network = new Network(false); OriginMigrationCoordinator gate = new OriginMigrationCoordinator(network);
            List<Boolean> results = new ArrayList<>();
            OriginMigrationCoordinator.Ticket a = gate.join(ok -> { throw new IllegalStateException("destroyed activity callback"); });
            gate.join(results::add); a.complete(true);
            check(!network.value); check(results.equals(Arrays.asList(true)));
        }
        System.out.println("Coordinator: " + checks + " state checks passed");
    }
}
