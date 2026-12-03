/** 16px stroke icons, drawn in `currentColor` so they inherit item tone. */

type Props = { size?: number; className?: string };

const base = (size: number) => ({
  width: size,
  height: size,
  viewBox: '0 0 16 16',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.5,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true,
});

export const Menu = ({ size = 20 }: Props) => (
  <svg {...base(size)}><path d="M2 3.5h12M2 8h12M2 12.5h12" /></svg>
);

export const HelmMark = ({ size = 24 }: Props) => (
  <svg {...base(size)} strokeWidth={0.8}>
    <circle cx="8" cy="8" r="5" /><circle cx="8" cy="8" r="2" />
    <path d="M8 0v6m0 4v6M0 8h6m4 0h6M2.3 2.3l4.3 4.3m2.8 2.8 4.3 4.3M2.3 13.7l4.3-4.3m2.8-2.8 4.3-4.3" />
  </svg>
);

export const ChevronRight = ({ size = 14, className }: Props) => (
  <svg {...base(size)} className={className}>
    <path d="M6 3.5 10.5 8 6 12.5" />
  </svg>
);

export const ArrowUp = ({ size = 16, className }: Props) => (
  <svg {...base(size)} className={className}>
    <path d="M8 13V3.5M3.5 8 8 3.5 12.5 8" />
  </svg>
);

export const ArrowDown = ({ size = 14, className }: Props) => (
  <svg {...base(size)} className={className}>
    <path d="M8 3v9.5M3.5 8 8 12.5 12.5 8" />
  </svg>
);

export const Stop = ({ size = 14, className }: Props) => (
  <svg {...base(size)} className={className}>
    <rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor" stroke="none" />
  </svg>
);

/** Steer: an arrow bending mid-flight — inject guidance without stopping. */
export const Steer = ({ size = 16, className }: Props) => (
  <svg {...base(size)} className={className}>
    <path d="M3 12.5c4.5 0 4-7 9-7" />
    <path d="M9 3.5 12.5 5.5 10.5 9" />
  </svg>
);

export const Shield = ({ size = 14, className }: Props) => (
  <svg {...base(size)} className={className}>
    <path d="M8 1.8 13 3.6v4.1c0 3-2.1 5.2-5 6.5-2.9-1.3-5-3.5-5-6.5V3.6z" />
  </svg>
);

export const Plus = ({ size = 15, className }: Props) => (
  <svg {...base(size)} className={className}>
    <path d="M8 3.5v9M3.5 8h9" />
  </svg>
);

export const Photo = ({ size = 18, className }: Props) => (
  <svg {...base(size)} className={className}>
    <rect x="2" y="2" width="12" height="12" rx="2" />
    <circle cx="5.5" cy="5.5" r="1" />
    <path d="m2 11 4-4 3 3 2-2 3 3" />
  </svg>
);

export const Threads = ({ size = 15, className }: Props) => (
  <svg {...base(size)} className={className}>
    <path d="M3 4.5h10M3 8h10M3 11.5h6.5" />
  </svg>
);

export const Folder = ({ size = 14, className }: Props) => (
  <svg {...base(size)} className={className}>
    <path d="M2.5 4.5c0-.6.4-1 1-1h3l1.5 1.7h4.5c.6 0 1 .4 1 1v6c0 .6-.4 1-1 1h-9c-.6 0-1-.4-1-1z" />
  </svg>
);

export const Check = ({ size = 14, className }: Props) => (
  <svg {...base(size)} className={className}>
    <path d="M3 8.5 6.5 12 13 4.5" />
  </svg>
);

export const Up = ({ size = 14, className }: Props) => (
  <svg {...base(size)} className={className}>
    <path d="M8 12.5v-9M4 7l4-3.5L12 7" />
  </svg>
);

export const Camera = ({ size = 16, className }: Props) => (
  <svg {...base(size)} className={className}>
    <path d="M2.5 5.5c0-.6.4-1 1-1h1.6l1-1.5h3.8l1 1.5h1.6c.6 0 1 .4 1 1v6c0 .6-.4 1-1 1h-9c-.6 0-1-.4-1-1z" />
    <circle cx="8" cy="8.3" r="2.1" />
  </svg>
);

/** Live voice: three sound bars. The call's presence is the room's glow, not an orb. */
export const Waveform = ({ size = 16, className }: Props) => (
  <svg {...base(size)} className={className}>
    <path d="M4 6.5v3M8 3.5v9M12 5.5v5" />
  </svg>
);

export const Mic = ({ size = 16, className }: Props) => (
  <svg {...base(size)} className={className}>
    <rect x="6" y="2" width="4" height="7" rx="2" />
    <path d="M3.8 8.2a4.2 4.2 0 0 0 8.4 0M8 12.4v1.8" />
  </svg>
);

/** Schedule-style queue affordance: a clock with a short wait hand. */
export const Queue = ({ size = 15, className }: Props) => (
  <svg {...base(size)} className={className}>
    <circle cx="8" cy="8" r="5.25" />
    <path d="M8 5v3l2 1.2" />
  </svg>
);

export const Terminal = ({ size = 15, className }: Props) => (
  <svg {...base(size)} className={className}>
    <rect x="2.5" y="3" width="11" height="10" rx="1.4" />
    <path d="m5 6 1.8 1.8L5 9.6M8.8 10h2.4" />
  </svg>
);

/** A laptop: the screen view (screen.html). */
export const Laptop = ({ size = 15, className }: Props) => (
  <svg {...base(size)} className={className}>
    <rect x="3" y="3.5" width="10" height="7" rx="1.2" />
    <path d="M1.5 12.5h13" />
  </svg>
);

export const Fork = ({ size = 14, className }: Props) => (
  <svg {...base(size)} className={className}>
    <circle cx="4.5" cy="3.5" r="1.6" />
    <circle cx="11.5" cy="3.5" r="1.6" />
    <circle cx="8" cy="12.5" r="1.6" />
    <path d="M4.5 5.1v1.2c0 2 3.5 2 3.5 4v.6M11.5 5.1v1.2c0 2-3.5 2-3.5 4" />
  </svg>
);

export const Gear = ({ size = 15, className }: Props) => (
  <svg {...base(size)} className={className}>
    <circle cx="8" cy="8" r="2.2" />
    <path d="M8 1.8v2M8 12.2v2M1.8 8h2M12.2 8h2M3.6 3.6l1.4 1.4M11 11l1.4 1.4M12.4 3.6 11 5M5 11l-1.4 1.4" />
  </svg>
);

/** A two-leaf gate between posts — the house gates. */
export const GateGlyph = ({ size = 16, className }: Props) => (
  <svg {...base(size)} className={className}>
    <path d="M2.5 13.5v-10M13.5 13.5v-10M2.5 5.5h11M2.5 10h11M6.2 5.5v4.5M9.8 5.5v4.5" />
  </svg>
);

export const Copy = ({ size = 14, className }: Props) => (
  <svg {...base(size)} className={className}>
    <rect x="5.5" y="5.5" width="8" height="8" rx="1.6" />
    <path d="M10.5 3.2V3c0-.6-.4-1-1-1H3.5c-.6 0-1 .4-1 1v6c0 .6.4 1 1 1h.3" />
  </svg>
);

/** Three dots: more actions for one message. */
export const Dots = ({ size = 16, className }: Props) => (
  <svg {...base(size)} className={className} strokeWidth={2.2}>
    <path d="M3.5 8h.01M8 8h.01M12.5 8h.01" />
  </svg>
);

/** A model: an isometric cube. */
export const Cube = ({ size = 16, className }: Props) => (
  <svg {...base(size)} className={className}>
    <path d="M8 1.8 13.5 5v6L8 14.2 2.5 11V5z" />
    <path d="M2.5 5 8 8.2 13.5 5M8 8.2v6" />
  </svg>
);

export const Play = ({ size = 16, className }: Props) => (
  <svg {...base(size)} className={className}>
    <path d="M5 3.3v9.4L12.5 8z" />
  </svg>
);

/** A skill: a small four-point spark. */
export const Spark = ({ size = 16, className }: Props) => (
  <svg {...base(size)} className={className}>
    <path d="M8 2.2c.4 3 1.8 4.4 4.8 4.8-3 .4-4.4 1.8-4.8 4.8-.4-3-1.8-4.4-4.8-4.8 3-.4 4.4-1.8 4.8-4.8z" />
  </svg>
);

/** Return key: the palette's highlighted row runs on Enter. */
export const Enter = ({ size = 14, className }: Props) => (
  <svg {...base(size)} className={className}>
    <path d="M13 3.5v4.2c0 .7-.5 1.3-1.3 1.3H3.5M6.3 6.2 3.5 9l2.8 2.8" />
  </svg>
);

/** A circular arrow — read the house again. */
export const Refresh = ({ size = 16, className }: Props) => (
  <svg {...base(size)} className={className}>
    <path d="M12.9 6.2A5 5 0 1 0 13 9.3M12.9 2.6v3.6H9.3" />
  </svg>
);

/** A warning triangle — the house needs you (re-key, hub down). */
export const Alert = ({ size = 16, className }: Props) => (
  <svg {...base(size)} className={className}>
    <path d="M8 2.4 14 13H2Z M8 6.4v2.8" />
    <circle cx="8" cy="11.1" r="0.55" fill="currentColor" stroke="none" />
  </svg>
);
