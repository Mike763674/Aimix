package com.aimix.mobile;

import java.util.ArrayList;
import java.util.List;

/** One process-wide startup migration; followers share its terminal result. */
final class OriginMigrationCoordinator {
    interface Network { boolean blocked(); void block(boolean value); }
    interface Completion { void done(boolean success); }
    final class Ticket {
        private final Run run;
        private final boolean leader;
        private Completion callback;
        private boolean closed;
        private Ticket(Run run, boolean leader, Completion callback) { this.run = run; this.leader = leader; this.callback = callback; }
        boolean isLeader() { return leader; }
        void complete(boolean success) { OriginMigrationCoordinator.this.complete(this, success); }
        void cancel() { OriginMigrationCoordinator.this.cancel(this); }
    }
    private static final class Run {
        final boolean original;
        final List<OriginMigrationCoordinator.Ticket> members = new ArrayList<>();
        Run(boolean original) { this.original = original; }
    }
    private final Network network;
    private Run active;
    private boolean completed, result;

    OriginMigrationCoordinator(Network network) { this.network = network; }

    Ticket join(Completion callback) {
        Ticket ticket; boolean notify = false, value = false;
        synchronized (this) {
            if (completed) {
                ticket = new Ticket(null, false, null); ticket.closed = true; notify = true; value = result;
            } else if (active != null) {
                ticket = new Ticket(active, false, callback); active.members.add(ticket);
            } else {
                boolean original = false, observed = false;
                try {
                    original = network.blocked(); observed = true;
                    network.block(true);
                    active = new Run(original);
                    ticket = new Ticket(active, true, callback); active.members.add(ticket);
                } catch (RuntimeException | LinkageError unavailable) {
                    if (observed) restore(original);
                    completed = true; result = false;
                    ticket = new Ticket(null, false, null); ticket.closed = true; notify = true;
                }
            }
        }
        if (notify) callback.done(value);
        return ticket;
    }

    private boolean restore(boolean original) {
        try { network.block(original); return true; }
        catch (RuntimeException | LinkageError first) {
            try { network.block(original); return true; }
            catch (RuntimeException | LinkageError unavailable) { return false; }
        }
    }

    private void complete(Ticket leader, boolean success) {
        List<Completion> callbacks = new ArrayList<>(); boolean settled;
        synchronized (this) {
            if (leader.closed || !leader.leader || active != leader.run) return;
            Run run = active;
            // Retire every participant before restoring the one original value.
            // No Activity can later restore the intermediate blocked=true state.
            for (Ticket ticket : run.members) {
                ticket.closed = true;
                if (ticket.callback != null) callbacks.add(ticket.callback);
                ticket.callback = null;
            }
            run.members.clear(); active = null;
            settled = restore(run.original) && success;
            completed = true; result = settled;
        }
        // Home pages may start only after the process-global setting is restored.
        for (Completion callback : callbacks) {
            try { callback.done(settled); } catch (RuntimeException ignored) { /* One destroyed host cannot strand another. */ }
        }
    }

    private void cancel(Ticket ticket) {
        synchronized (this) {
            if (ticket.closed) return;
            if (!ticket.leader) { ticket.closed = true; ticket.callback = null; ticket.run.members.remove(ticket); return; }
        }
        complete(ticket, false);
    }
}
