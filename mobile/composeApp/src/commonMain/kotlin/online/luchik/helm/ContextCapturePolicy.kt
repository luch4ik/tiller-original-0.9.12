package online.luchik.helm

/** OS permission and app opt-in are independent; neither implies the other.
 * Category/workspace consent is enforced before invoking the platform sampler. */
internal fun contextLocationAllowed(
    foreground: Boolean,
    coarsePermission: Boolean,
    backgroundEnabled: Boolean,
    backgroundLocationEnabled: Boolean,
    backgroundPermission: Boolean,
): Boolean = coarsePermission && (foreground ||
    (backgroundEnabled && backgroundLocationEnabled && backgroundPermission))
