/**
 * The composer's `/` palette: built-in commands, sheets and the helm's skills
 * in one ranked list, plus what a typed `/command` means when it is sent.
 * Mirrors the native client's CommandPalette (ChatScreen.kt) so both apps
 * answer `/` the same way. Pure: no React, no network.
 */

export type Skill = { name: string; description: string; category: string };

/**
 * `GET /api/skills` answers `{skills:[{name,description,category?}], error?}`;
 * older helms sent the bare array. Rows without a usable name are dropped.
 */
export function parseSkills(body: unknown): { skills: Skill[]; error: string | null } {
  const list = Array.isArray(body) ? body : Array.isArray((body as { skills?: unknown })?.skills) ? (body as { skills: unknown[] }).skills : null;
  const error = !Array.isArray(body) && typeof (body as { error?: unknown })?.error === 'string' ? (body as { error: string }).error : null;
  if (!list) return { skills: [], error: error ?? 'The helm sent an unreadable skill list.' };
  const seen = new Set<string>();
  const skills: Skill[] = [];
  for (const row of list) {
    const name = typeof (row as { name?: unknown })?.name === 'string' ? (row as { name: string }).name.trim() : '';
    if (!name || !/^[\w:.-]{1,64}$/.test(name) || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    const description = (row as { description?: unknown }).description;
    const category = (row as { category?: unknown }).category;
    skills.push({
      name,
      description: typeof description === 'string' ? description.replace(/\s+/g, ' ').trim() : '',
      category: typeof category === 'string' && category.trim() ? category.trim() : 'skill',
    });
  }
  return { skills, error };
}

/**
 * The command being typed: a leading `/` and one token. A path is not a
 * command — `/home/example/x.log what broke?` must reach the agent untouched — so
 * a token containing another `/` never opens the palette or asks to confirm.
 */
export function slashToken(text: string): { token: string; rest: string } | null {
  const match = text.match(/^\/([^\s]*)(?:\s+([\s\S]*))?$/);
  if (!match) return null;
  const token = match[1];
  if (token.includes('/') || !/^[\w:.-]*$/.test(token)) return null;
  return { token, rest: (match[2] ?? '').trim() };
}

/** The palette is open while the first token is still being typed. */
export function paletteQuery(text: string): string | null {
  const parsed = slashToken(text);
  if (!parsed || /\s/.test(text)) return null;
  return parsed.token.toLowerCase();
}

export type Builtin = {
  name: string;
  hint: string;
  /** `insert`: put `/name ` in the composer and wait for the prompt; `open`: act at once. */
  kind: 'insert' | 'open';
  /** Typed forms that mean the same command. */
  aliases?: string[];
};

export type BuiltinCaps = { generation: boolean; coding: boolean; shell?: boolean };

/** What this helm can do from `/`, in the order the palette lists it. */
export function builtins(caps: BuiltinCaps): Builtin[] {
  const rows: Builtin[] = [];
  if (caps.generation) {
    rows.push(
      { name: 'img', hint: 'Generate an image', kind: 'insert', aliases: ['image'] },
      { name: 'tts', hint: 'Speak text aloud', kind: 'insert', aliases: ['say'] },
      { name: 'video', hint: 'Generate a video', kind: 'insert', aliases: ['vid'] },
    );
  }
  rows.push(
    { name: 'new', hint: 'Start a new chat', kind: 'open' },
    { name: 'model', hint: 'Pick the engine or model', kind: 'open' },
  );
  if (caps.coding) {
    rows.push(
      { name: 'mode', hint: 'Read, ask, auto or full access', kind: 'open' },
      { name: 'cwd', hint: 'Change the working directory', kind: 'open' },
    );
  }
  rows.push(
    { name: 'threads', hint: 'Your conversations', kind: 'open' },
    { name: 'settings', hint: 'Helm, engine and app settings', kind: 'open' },
  );
  return rows;
}

export type PaletteRow =
  | { kind: 'builtin'; key: string; name: string; hint: string; group: string; builtin: Builtin }
  | { kind: 'skill'; key: string; name: string; hint: string; group: string; skill: Skill };

/**
 * Rank, don't just filter: a name that starts with the query beats one that
 * contains it, which beats a category hit, which beats a hit in the prose —
 * typing "gate" must put `palgate` above every "Delegate coding to…" skill.
 */
export function paletteRows(query: string, commands: Builtin[], skills: Skill[]): PaletteRow[] {
  const q = query.trim().toLowerCase();
  const rows: PaletteRow[] = [];
  for (const builtin of commands) {
    const names = [builtin.name, ...(builtin.aliases ?? [])];
    if (q && !names.some((n) => n.startsWith(q)) && !builtin.hint.toLowerCase().includes(q)) continue;
    rows.push({ kind: 'builtin', key: `builtin:${builtin.name}`, name: builtin.name, hint: builtin.hint, group: builtin.kind === 'insert' ? 'create' : 'open', builtin });
  }
  const scored: [number, Skill][] = [];
  for (const skill of skills) {
    const name = skill.name.toLowerCase();
    const rank = !q || name.startsWith(q) ? 0
      : name.includes(q) ? 1
        : skill.category.toLowerCase().includes(q) ? 2
          : skill.description.toLowerCase().includes(q) ? 3
            : -1;
    if (rank >= 0) scored.push([rank, skill]);
  }
  scored.sort((a, b) => a[0] - b[0] || a[1].name.localeCompare(b[1].name));
  for (const [, skill] of scored) {
    rows.push({ kind: 'skill', key: `skill:${skill.name}`, name: skill.name, hint: skill.description, group: skill.category, skill });
  }
  return rows;
}

export type SlashIntent =
  | { kind: 'none' }
  | { kind: 'generate'; media: 'image' | 'speech' | 'video'; prompt: string }
  | { kind: 'open'; name: string }
  | { kind: 'skill'; skill: Skill; args: string }
  | { kind: 'unknown'; token: string };

/** What sending this text means. `none`: ordinary text for the agent. */
export function slashIntent(text: string, commands: Builtin[], skills: Skill[]): SlashIntent {
  const parsed = slashToken(text.trim());
  if (!parsed || !parsed.token) return { kind: 'none' };
  const token = parsed.token.toLowerCase();
  const builtin = commands.find((c) => c.name === token || c.aliases?.includes(token));
  if (builtin?.kind === 'insert') {
    // A generator without a prompt is not runnable yet; keep it as typed.
    if (!parsed.rest) return { kind: 'unknown', token: parsed.token };
    const media = builtin.name === 'img' ? 'image' : builtin.name === 'video' ? 'video' : 'speech';
    return { kind: 'generate', media, prompt: parsed.rest };
  }
  if (builtin) return { kind: 'open', name: builtin.name };
  const skill = skills.find((s) => s.name.toLowerCase() === token);
  if (skill) return { kind: 'skill', skill, args: parsed.rest };
  return { kind: 'unknown', token: parsed.token };
}

/**
 * Skills belong to the Hermes gateway, which takes them as plain language
 * (same words as Session.kt `hermesSkillPrompt`).
 */
export function hermesSkillPrompt(skillName: string, args: string): string {
  const rest = args.trim();
  return rest ? `use ${skillName}: ${rest}` : `use the ${skillName} skill`;
}
