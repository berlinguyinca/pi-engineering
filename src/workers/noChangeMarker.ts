/**
 * Marker clause appended to a `loop_prevented` failure when the worker is a
 * MUTATING role that made NO changes vs base.
 *
 * Unlike {@link ALREADY_SATISFIED_MARKER}, this is NOT a worker assertion — the
 * worker was killed by the loop guard before it could report. But the
 * observable facts (a mutating task, prevented from making progress, nothing
 * committed) are exactly the "nothing to do" signature, and without this the
 * bare `loop_prevented` failure matches no classifier rule and is auto-retried
 * or auto-repaired — a weak implementer that cannot conclude "already
 * satisfied" (and so never emits the success-only marker) spirals forever,
 * each repair task re-discovering the same wall. Routing this to
 * REQUIREMENT_AMBIGUITY parks the mission for the operator instead.
 */
export const NO_CHANGE_LOOP_PREVENTED_MARKER = "loop_prevented_no_change_vs_base";
