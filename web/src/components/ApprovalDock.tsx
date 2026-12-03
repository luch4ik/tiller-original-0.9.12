/**
 * Approvals dock above the composer — codex is *blocked* until answered, so
 * the decision lives at the thumb, never lost somewhere in the scrollback.
 */
import { useCallback, useEffect, useRef } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { homely, stripShellWrapper } from '../lib/format';
import { buzz, HAPTIC } from '../lib/haptics';
import { PRESS, SLIDE } from '../lib/motion';
import type { DecisionError } from '../lib/useHelm';
import type { Approval, Verdict } from '../lib/protocol';
import { Shield } from './Icons';

type Props = {
  approvals: Approval[];
  onDecide: (approval: Approval, verdict: Verdict) => void;
  /** Approval ids whose decision is still on the wire — one tap, one POST. */
  deciding?: ReadonlySet<number>;
  decisionErrors?: Readonly<Record<number, DecisionError>>;
};

type FsEntry = { access?: string; path?: { path?: string; pattern?: string; value?: { kind?: string } } };

/** What a permissions request asks for, one grant per line. */
function permissionLines(permissions: unknown): string[] {
  const profile = (permissions ?? {}) as {
    network?: { enabled?: boolean | null } | null;
    fileSystem?: { read?: string[] | null; write?: string[] | null; entries?: FsEntry[] | null } | null;
  };
  const fs = profile.fileSystem ?? {};
  return [
    profile.network?.enabled ? 'network access' : null,
    ...(fs.write ?? []).map((path) => `write ${homely(path, 3)}`),
    ...(fs.read ?? []).map((path) => `read ${homely(path, 3)}`),
    ...(fs.entries ?? []).map((entry) => {
      const target = entry.path?.path ? homely(entry.path.path, 3) : entry.path?.pattern ?? entry.path?.value?.kind ?? '';
      return `${entry.access ?? 'access'} ${target}`.trim();
    }),
  ].filter((line): line is string => Boolean(line));
}

function describe(approval: Approval): {
  verb: string;
  body: string | null;
  mono: boolean;
  /** An MCP server's sign-in or consent page (url-mode elicitation). */
  link?: string;
} {
  const params = approval.params ?? {};
  const method = approval.method;

  // An MCP server asking for consent or input; codex's own MCP tool-call
  // approvals arrive this way too (`_meta.codex_approval_kind`).
  if (method === 'mcpServer/elicitation/request') {
    const meta = (params._meta ?? {}) as Record<string, unknown>;
    const server = typeof params.serverName === 'string' ? params.serverName : null;
    const tool = typeof meta.tool_title === 'string' ? meta.tool_title : null;
    const url = params.mode === 'url' && typeof params.url === 'string' ? params.url : undefined;
    const source = tool && server ? `${server} · ${tool}` : tool ?? server;
    const lines = [typeof params.message === 'string' ? params.message : null, source].filter(Boolean);
    return {
      verb: meta.codex_approval_kind === 'mcp_tool_call' ? 'tool' : url ? 'open' : 'confirm',
      body: lines.join('\n') || null,
      mono: false,
      ...(url ? { link: url } : {}),
    };
  }
  if (method === 'hermes/approval' || method.includes('commandExecution') || method.includes('execCommand')) {
    // A managed-network approval names a host, not a command.
    const network = params.networkApprovalContext as { host?: string; protocol?: string } | null | undefined;
    if (network?.host && !params.command) {
      return { verb: 'network', body: `${network.protocol ? `${network.protocol} ` : ''}${network.host}`, mono: true };
    }
    const raw = Array.isArray(params.command)
      ? (params.command as string[]).join(' ')
      : (params.command ?? '');
    // `writeStdin`: input for a terminal that is already running.
    return { verb: params.kind === 'writeStdin' ? 'type' : 'run', body: stripShellWrapper(String(raw)), mono: true };
  }
  if (method.includes('fileChange') || method.includes('applyPatch')) {
    const paths = (params.changes ?? [])
      .map((change) => change.path)
      .filter(Boolean)
      .join('\n');
    return { verb: 'edit', body: paths || (params.grantRoot ?? null), mono: true };
  }
  if (method.includes('permissions')) {
    const lines = [params.reason ?? null, ...permissionLines(params.permissions)].filter(Boolean);
    return { verb: 'permission', body: lines.join('\n') || null, mono: false };
  }
  return { verb: 'approve', body: approval.method, mono: true };
}

export function ApprovalDock({ approvals, onDecide, deciding, decisionErrors }: Props) {
  const approval = approvals[0];
  const busy = approval ? deciding?.has(approval.id) === true : false;

  // A new approval is the one moment worth pulling the hand to the phone.
  const seen = useRef(0);
  useEffect(() => {
    if (approvals.length > seen.current) buzz(HAPTIC.approval);
    seen.current = approvals.length;
  }, [approvals.length]);

  const decide = (a: Approval, verdict: Verdict) => {
    buzz(HAPTIC.decide);
    onDecide(a, verdict);
  };

  // An alertdialog takes focus when it appears: the first choice, so a keyboard
  // or screen reader lands on the decision. A stable callback runs once per dock.
  const takeFocus = useCallback((node: HTMLDivElement | null) => {
    node?.querySelector<HTMLElement>('button:not([disabled])')?.focus({ preventScroll: true });
  }, []);

  return (
    <AnimatePresence>
      {approval && (
        <motion.div
          key={approval.id}
          ref={takeFocus}
          className="dock"
          role="alertdialog"
          aria-label="Approval required"
          initial={{ opacity: 0, y: 34, scale: 0.98 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: 20, scale: 0.98, transition: { duration: 0.16 } }}
          transition={SLIDE}
        >
          {(() => {
            const { verb, body, mono, link } = describe(approval);
            const cwd = approval.params?.cwd;
            const reason = approval.params?.reason;
            return (
              <>
                <div className="dock__head">
                  <span className="dock__badge">
                    <Shield size={12} />
                    approval
                  </span>
                  <span className="dock__verb">{verb}</span>
                  {approvals.length > 1 && (
                    <span className="dock__queue">1 of {approvals.length}</span>
                  )}
                </div>

                {body && (
                  <div className="dock__body" data-mono={mono || undefined}>
                    {body}
                  </div>
                )}
                {link && (
                  <div className="dock__body" data-mono>
                    <a href={link} target="_blank" rel="noopener noreferrer">{link}</a>
                  </div>
                )}

                {(cwd || (reason && mono)) && (
                  <div className="dock__meta">
                    {cwd && <span className="dock__chip">{homely(String(cwd), 3)}</span>}
                    {reason && mono && <span className="dock__reason">{String(reason)}</span>}
                  </div>
                )}

                {decisionErrors?.[approval.id] && <p className="problem-line" role="alert"><span>{decisionErrors[approval.id].message}</span><button type="button" disabled={busy} onClick={() => decide(approval, decisionErrors[approval.id].verdict)}>Retry</button></p>}
                <div className="dock__actions">
                  <motion.button
                    type="button"
                    className="btn btn--ghost"
                    disabled={busy}
                    whileTap={{ scale: 0.96, transition: PRESS }}
                    onClick={() => decide(approval, 'deny')}
                  >
                    Deny
                  </motion.button>
                  <div className="dock__space" />
                  <motion.button
                    type="button"
                    className="btn"
                    disabled={busy}
                    whileTap={{ scale: 0.96, transition: PRESS }}
                    onClick={() => decide(approval, 'session')}
                  >
                    Session
                  </motion.button>
                  <motion.button
                    type="button"
                    className="btn btn--warm"
                    disabled={busy}
                    whileTap={{ scale: 0.96, transition: PRESS }}
                    onClick={() => decide(approval, 'once')}
                  >
                    Allow once
                  </motion.button>
                </div>
              </>
            );
          })()}
        </motion.div>
      )}
    </AnimatePresence>
  );
}
