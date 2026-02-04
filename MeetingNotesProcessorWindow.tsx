/**
 * MeetingNotesProcessorWindow.tsx
 *
 * Main UI component for the Meeting Notes Processor workflow.
 * Transforms raw meeting notes into three structured outputs:
 *   1. Action Items Checklist (Markdown with priorities & deadlines)
 *   2. Follow-Up Email (configurable formal/casual tone)
 *   3. Meeting Summary (attendees, key points, decisions)
 *
 * Architecture:
 * - Runs as a dynamic window inside ContextUI — no bundled imports.
 *   React, hooks, and Node APIs are injected globally by the host app.
 * - Communicates with a FastAPI backend (meeting_notes_server.py) over
 *   HTTP on a fixed port. The server is started/stopped via Electron IPC.
 *
 * Server Lifecycle:
 * - Auto-starts the Python server on component mount via IPC.
 * - Polls /health every 3 seconds to detect when the server is ready.
 * - Uses a `stoppedByUser` ref to prevent health checks from
 *   re-flagging the server as "running" after a manual stop.
 * - Cleanup on unmount stops the polling interval (server keeps running
 *   for potential re-mount).
 *
 * Data Flow:
 *   User input → POST /process (with meeting_type & email_tone) →
 *   Server returns { action_items_md, email_text, summary_text } →
 *   Rendered in three collapsible OutputSection panels.
 *
 * Design Decisions:
 * - No minimum character validation on input — even short notes
 *   (e.g. "Sarah will review docs by Friday") contain valid action items.
 *   A previous 50-char minimum was removed because it blocked legitimate
 *   short-form inputs without adding safety value.
 * - `stoppedByUser` is a ref (not state) because it's a synchronous flag
 *   read inside an async interval callback. Using state would cause stale
 *   closures and unnecessary re-renders.
 */

// NO IMPORTS — dynamic window. All dependencies are provided globally by the host app.
/* globals React, useState, useEffect, navigator */
declare const React: any;
declare function useState<T=any>(initial?: T): [T, (val: T | ((prev: T) => T)) => void];
declare function useEffect(effect: () => any, deps?: any[]): void;

/** Port the FastAPI backend listens on. Must match meeting_notes_server.py's default. */
const SERVER_PORT = 8801;

/** Sample meeting notes pre-loaded via "Load Example" button for first-time users. */
const EXAMPLE_NOTES = `Team Standup - Jan 25, 2026
Present: Sarah, John, Mike

Discussed Q1 goals and budget. Sarah will review the budget proposal
by Friday. Need to finalize client presentation by Tuesday - John
is handling this.

Decided to postpone feature launch from Feb 1 to Feb 15 to ensure
quality. Mike raised concerns about timeline - we'll revisit in
Monday's meeting.

Action items:
- Schedule team offsite for Q1 (Mike, next week)
- Update project documentation (Team, end of month)
- Research new collaboration tools (low priority)

Approved marketing budget increase of $50K. Decided to hire
additional designer.

Next meeting: Monday Feb 3, 10am`;

/**
 * Main Meeting Notes Processor component.
 *
 * Renders the full single-page UI: header with server controls, input area
 * with configuration dropdowns, and collapsible output panels.
 *
 * State Management:
 * - UI-affecting values use useState (triggers re-render on change).
 * - The `stoppedByUser` flag uses useRef because it's a synchronous signal
 *   consumed inside an async setInterval callback — useState would create
 *   stale closures and also cause unnecessary re-renders.
 */
export const MeetingNotesProcessorWindow: React.FC = () => {
  // ── Core input/output state ──────────────────────────────────────────
  const [inputText, setInputText] = useState('');
  const [isProcessing, setIsProcessing] = useState(false);
  const [outputs, setOutputs] = useState<{
    actionItems: string;
    email: string;
    summary: string;
  } | null>(null);

  // ── UI interaction state ─────────────────────────────────────────────
  const [copiedSection, setCopiedSection] = useState<string | null>(null);
  const [selectedMeetingType, setSelectedMeetingType] = useState<string>('Project Review');
  const [selectedEmailTone, setSelectedEmailTone] = useState<string>('Formal');

  // ── Server lifecycle state ───────────────────────────────────────────
  const [serverRunning, setServerRunning] = useState(false);
  const [connecting, setConnecting] = useState(false);

  /**
   * Ref (not state) to track whether the user explicitly stopped the server.
   * Read synchronously inside the health-check interval to decide whether
   * to skip polling. Using state here would cause stale-closure bugs
   * because the interval captures the value at creation time.
   */
  const stoppedByUser = React.useRef(false);

  /** Electron IPC bridge — null when running outside Electron (e.g. tests). */
  const ipcRenderer = (window as any).require?.('electron')?.ipcRenderer;

  /**
   * Starts the FastAPI backend server via Electron IPC.
   *
   * Lifecycle:
   * 1. Guards against duplicate starts (no-op if already running or connecting).
   * 2. Clears the `stoppedByUser` flag so health polling resumes.
   * 3. Stops any orphaned instance first (prevents port conflicts).
   * 4. Resolves the absolute path to meeting_notes_server.py using the
   *    user's home directory — avoids hard-coded paths across machines.
   * 5. Picks the first available Python venv (requirement: at least one
   *    venv must be registered in ContextUI).
   * 6. Launches the server. Actual "connected" state is set by the
   *    health-check interval, not here — we only set `connecting`.
   */
  const startServer = async () => {
    if (!ipcRenderer || serverRunning || connecting) return;
    stoppedByUser.current = false;
    setConnecting(true);
    try {
      // Kill any orphaned instance to avoid EADDRINUSE on the port
      try {
        await ipcRenderer.invoke('python-stop-script-server', 'meeting_notes_processor');
      } catch {}

      // Build the absolute script path from the user's home directory
      const os = (window as any).require?.('os');
      const path = (window as any).require?.('path');
      const homeDir = os?.homedir?.() || '';
      const scriptPath = path?.join(
        homeDir, 'ContextUI', 'default', 'workflows',
        'user_workflows', 'MeetingNotesProcessor', 'meeting_notes_server.py'
      ) || '';
      if (!scriptPath) { setConnecting(false); return; }

      // Use the first registered Python venv to run the server
      const venvResult = await ipcRenderer.invoke('python-list-venvs');
      const venvName = venvResult?.success && venvResult.venvs?.length > 0
        ? venvResult.venvs[0].name : '';
      if (!venvName) { setConnecting(false); return; }

      await ipcRenderer.invoke('python-start-script-server', {
        venvName,
        scriptPath,
        port: SERVER_PORT,
        serverName: 'meeting_notes_processor',
      });
    } catch {}
    // Note: We don't set serverRunning=true here. The health-check
    // interval will detect the server is alive and flip the state,
    // ensuring we only show "Connected" when /health actually responds.
  };

  /**
   * Stops the FastAPI backend server and immediately updates UI state.
   *
   * Critical: Sets `stoppedByUser.current = true` BEFORE the IPC call.
   * This prevents a race condition where the health-check interval fires
   * between the stop request and the server actually shutting down —
   * without this flag, the health check would see the server still alive
   * and set `serverRunning` back to true, making it appear restarted.
   */
  const stopServer = async () => {
    if (!ipcRenderer) return;
    stoppedByUser.current = true;
    try {
      await ipcRenderer.invoke('python-stop-script-server', 'meeting_notes_processor');
    } catch {}
    setServerRunning(false);
    setConnecting(false);
  };

  /**
   * Auto-start server on mount and poll /health every 3 seconds.
   *
   * Why an interval instead of a one-time check:
   *   The Python server takes a variable amount of time to boot (venv
   *   activation, FastAPI startup). Polling lets us show "Starting..."
   *   until the server is actually responsive, regardless of boot time.
   *
   * The `mounted` flag prevents React state updates after unmount
   * (avoids "Can't perform a React state update on an unmounted
   * component" warnings).
   *
   * Critical: The `stoppedByUser` guard at the top of the interval
   * callback is what prevents the auto-restart illusion. Without it,
   * if the user clicks Stop and the server hasn't fully exited yet,
   * the next health check would see a 200 OK and flip serverRunning
   * back to true — making the UI flash "Connected" after a stop.
   */
  useEffect(() => {
    let mounted = true;
    startServer();

    const interval = setInterval(async () => {
      // Skip health check when user manually stopped the server.
      // Without this, the poll could see the server still alive during
      // shutdown and re-flag it as running (the "phantom restart" bug).
      if (stoppedByUser.current) return;
      try {
        const res = await fetch(`http://127.0.0.1:${SERVER_PORT}/health`);
        if (res.ok && mounted) {
          setServerRunning(true);
          setConnecting(false);
        }
      } catch {
        // Server not reachable — mark as disconnected
        if (mounted) setServerRunning(false);
      }
    }, 3000);

    return () => {
      mounted = false;
      clearInterval(interval);
    };
  }, []); // eslint-disable-line — startServer is stable (no deps that change)

  /**
   * Sends meeting notes to the backend for processing.
   *
   * API Contract:
   *   POST /process
   *   Request:  { text: string, meeting_type: string, email_tone: string }
   *   Response: { action_items_md: string, email_text: string, summary_text: string }
   *
   * The backend runs a rules-based extraction pipeline (with optional LLM
   * refinement) and returns pre-formatted Markdown/plain-text outputs.
   *
   * Error Handling:
   * - Network or server errors are caught and displayed inline in the
   *   Action Items panel so the user sees feedback without a modal/toast.
   * - Email and summary are cleared on error to avoid showing stale data.
   *
   * No minimum input length validation — even short notes like
   * "Sarah will review docs by Friday" contain valid action items.
   * A previous 50-character minimum was removed for this reason.
   */
  const processNotes = async () => {
    if (!inputText.trim()) return;

    setIsProcessing(true);
    try {
      const response = await fetch(`http://127.0.0.1:${SERVER_PORT}/process`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: inputText,
          meeting_type: selectedMeetingType,
          email_tone: selectedEmailTone,
        }),
      });

      if (!response.ok) throw new Error(`Server error: ${response.status}`);

      const data = await response.json();
      setOutputs({
        actionItems: data.action_items_md || '',
        email: data.email_text || '',
        summary: data.summary_text || '',
      });
    } catch (err: any) {
      // Show error inline in the action items panel rather than a disruptive modal
      setOutputs({
        actionItems: `Error: ${err?.message || 'Processing failed. Check that the server is running.'}`,
        email: '',
        summary: '',
      });
    } finally {
      setIsProcessing(false);
    }
  };

  /** Copies output text to clipboard and shows a "Copied!" confirmation for 2 seconds. */
  const copyToClipboard = async (text: string, section: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedSection(section);
      setTimeout(() => setCopiedSection(null), 2000);
    } catch {}
  };

  /** Clears all input and output state, returning the UI to its initial empty state. */
  const resetAll = () => {
    setInputText('');
    setOutputs(null);
    setCopiedSection(null);
  };

  // Disable the "Generate Outputs" button unless we have input, aren't
  // already processing, and the server is confirmed alive via health check.
  const buttonDisabled = !inputText.trim() || isProcessing || !serverRunning;

  // ── Derived UI indicators ──────────────────────────────────────────
  // Three-state status: Connected (green) → Starting (amber) → Disconnected (red)
  const statusLabel = serverRunning ? 'Connected' : connecting ? 'Starting...' : 'Disconnected';
  const statusColor = serverRunning ? '#22c55e' : connecting ? '#f59e0b' : '#ef4444';

  // ── Render ────────────────────────────────────────────────────────────
  // Layout: fixed header with server controls, scrollable main content area.
  // Dark theme (#0f172a base) with Slate color palette from Tailwind.
  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', background: '#0f172a', color: '#e2e8f0', fontFamily: 'system-ui, -apple-system, sans-serif' }}>
      {/* ── Header: title + server status indicator + start/stop button ── */}
      <div style={{ padding: '16px 20px', borderBottom: '1px solid rgba(255,255,255,0.1)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexShrink: 0 }}>
        <div>
          <h1 style={{ margin: 0, fontSize: '18px', fontWeight: 700, color: '#60a5fa' }}>Meeting Notes Processor</h1>
          <p style={{ margin: '4px 0 0', fontSize: '12px', color: '#94a3b8' }}>Transform notes into action items, emails, and summaries</p>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
          {/* Status indicator */}
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
            <span style={{
              display: 'inline-block',
              width: '8px',
              height: '8px',
              borderRadius: '50%',
              background: statusColor,
            }} />
            <span style={{ fontSize: '12px', color: '#94a3b8' }}>{statusLabel}</span>
          </div>
          {/* Server control button */}
          {serverRunning ? (
            <button
              onClick={stopServer}
              style={{
                padding: '4px 12px',
                borderRadius: '4px',
                border: '1px solid #ef4444',
                background: 'transparent',
                color: '#f87171',
                fontSize: '12px',
                fontWeight: 500,
                cursor: 'pointer',
              }}
            >
              Stop
            </button>
          ) : (
            <button
              onClick={startServer}
              disabled={connecting}
              style={{
                padding: '4px 12px',
                borderRadius: '4px',
                border: '1px solid #3b82f6',
                background: 'transparent',
                color: connecting ? '#64748b' : '#60a5fa',
                fontSize: '12px',
                fontWeight: 500,
                cursor: connecting ? 'not-allowed' : 'pointer',
                opacity: connecting ? 0.5 : 1,
              }}
            >
              {connecting ? 'Starting...' : 'Start'}
            </button>
          )}
        </div>
      </div>

      {/* ── Main scrollable content area ── */}
      <div style={{ flex: 1, overflow: 'auto', padding: '20px' }}>
        {/* ── Input card: textarea + config selectors + submit button ── */}
        <div style={{ background: '#1e293b', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '8px', padding: '16px', marginBottom: '20px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' }}>
            <label style={{ fontSize: '14px', fontWeight: 600, color: '#e2e8f0' }}>Meeting Notes</label>
            <div style={{ display: 'flex', gap: '8px' }}>
              <button
                onClick={() => setInputText(EXAMPLE_NOTES)}
                style={{
                  padding: '4px 12px',
                  borderRadius: '4px',
                  border: '1px solid rgba(255,255,255,0.1)',
                  background: 'transparent',
                  color: '#60a5fa',
                  fontSize: '12px',
                  cursor: 'pointer',
                }}
              >
                Load Example
              </button>
              <button
                onClick={() => setInputText('')}
                style={{
                  padding: '4px 12px',
                  borderRadius: '4px',
                  border: '1px solid rgba(255,255,255,0.1)',
                  background: 'transparent',
                  color: '#94a3b8',
                  fontSize: '12px',
                  cursor: 'pointer',
                }}
              >
                Clear
              </button>
            </div>
          </div>

          <textarea
            value={inputText}
            onChange={(e) => setInputText(e.target.value)}
            placeholder="Paste your meeting notes here..."
            rows={10}
            style={{
              width: '100%',
              padding: '12px',
              borderRadius: '6px',
              border: '1px solid rgba(255,255,255,0.1)',
              background: '#0f172a',
              color: '#e2e8f0',
              fontFamily: 'Monaco, Consolas, monospace',
              fontSize: '13px',
              resize: 'vertical',
              boxSizing: 'border-box',
            }}
          />

          {/* Configuration selectors — sent to the backend as processing parameters.
              Meeting type affects summary format; email tone toggles formal/casual language. */}
          <div style={{ display: 'flex', gap: '16px', marginTop: '14px', alignItems: 'flex-end' }}>
            {/* Meeting Type dropdown — passed as `meeting_type` in POST /process */}
            <div>
              <label style={{ display: 'block', fontSize: '12px', color: '#64748b', marginBottom: '4px' }}>Meeting Type</label>
              <select
                value={selectedMeetingType}
                onChange={(e) => setSelectedMeetingType(e.target.value)}
                style={{
                  padding: '8px 12px',
                  borderRadius: '6px',
                  border: '1px solid rgba(255,255,255,0.1)',
                  background: '#0f172a',
                  color: '#e2e8f0',
                  fontSize: '13px',
                  cursor: 'pointer',
                  minWidth: '150px',
                }}
              >
                <option>Standup</option>
                <option>1:1</option>
                <option>Project Review</option>
              </select>
            </div>

            {/* Email Tone pill toggle — passed as `email_tone` in POST /process */}
            <div>
              <label style={{ display: 'block', fontSize: '12px', color: '#64748b', marginBottom: '4px' }}>Email Tone</label>
              <div style={{ display: 'flex', background: '#334155', borderRadius: '6px', padding: '2px' }}>
                {(['Formal', 'Casual'] as const).map((tone) => (
                  <button
                    key={tone}
                    onClick={() => setSelectedEmailTone(tone)}
                    style={{
                      padding: '6px 16px',
                      borderRadius: '5px',
                      border: 'none',
                      background: selectedEmailTone === tone ? '#2563eb' : 'transparent',
                      color: selectedEmailTone === tone ? '#ffffff' : '#94a3b8',
                      fontSize: '13px',
                      fontWeight: 500,
                      cursor: 'pointer',
                      transition: 'background 0.15s, color 0.15s',
                    }}
                  >
                    {tone}
                  </button>
                ))}
              </div>
            </div>

            <div style={{ flex: 1 }} />
          </div>

          {/* Processing status feedback */}
          {isProcessing && (
            <div style={{ fontSize: '12px', color: '#60a5fa', marginTop: '10px', fontStyle: 'italic' }}>
              Generating a {selectedMeetingType} summary with {selectedEmailTone} tone...
            </div>
          )}

          {/* Submit row */}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '10px' }}>
            <span style={{ fontSize: '12px', color: '#64748b' }}>{inputText.length} characters</span>
            <button
              onClick={processNotes}
              disabled={buttonDisabled}
              style={{
                padding: '10px 24px',
                borderRadius: '6px',
                border: 'none',
                background: buttonDisabled ? '#334155' : '#2563eb',
                color: 'white',
                fontSize: '14px',
                fontWeight: 600,
                cursor: buttonDisabled ? 'not-allowed' : 'pointer',
                opacity: buttonDisabled ? 0.5 : 1,
              }}
            >
              {isProcessing ? 'Processing...' : !serverRunning ? 'Waiting for server...' : 'Generate Outputs'}
            </button>
          </div>
        </div>

        {/* ── Output panels: rendered only after successful (or errored) processing.
              Each section has a distinct accent color for quick visual scanning. ── */}
        {outputs && (
          <div>
            <OutputSection
              title="Action Items Checklist"
              content={outputs.actionItems}
              section="actionItems"
              copiedSection={copiedSection}
              onCopy={copyToClipboard}
              accentColor="#22c55e"
            />
            <OutputSection
              title="Follow-Up Email"
              content={outputs.email}
              section="email"
              copiedSection={copiedSection}
              onCopy={copyToClipboard}
              accentColor="#3b82f6"
            />
            <OutputSection
              title="Meeting Summary"
              content={outputs.summary}
              section="summary"
              copiedSection={copiedSection}
              onCopy={copyToClipboard}
              accentColor="#a855f7"
            />
            <button
              onClick={resetAll}
              style={{
                width: '100%',
                padding: '10px',
                borderRadius: '6px',
                border: '1px solid rgba(255,255,255,0.1)',
                background: 'transparent',
                color: '#94a3b8',
                fontSize: '13px',
                fontWeight: 600,
                cursor: 'pointer',
                marginBottom: '20px',
              }}
            >
              Start New
            </button>
          </div>
        )}
      </div>
    </div>
  );
};

/**
 * Collapsible panel that displays a single processing output (action items,
 * email, or summary) with a copy-to-clipboard button.
 *
 * @param title        - Panel heading text (e.g. "Action Items Checklist")
 * @param content      - Pre-formatted text content from the backend
 * @param section      - Unique key identifying this panel (used for copy feedback)
 * @param copiedSection - Currently copied section key, or null (drives "Copied!" state)
 * @param onCopy       - Callback to copy text and set copiedSection in parent
 * @param accentColor  - Left-border color for visual distinction between panels
 *                        (green = action items, blue = email, purple = summary)
 */
function OutputSection({ title, content, section, copiedSection, onCopy, accentColor }: {
  title: string;
  content: string;
  section: string;
  copiedSection: string | null;
  onCopy: (text: string, section: string) => void;
  accentColor: string;
}) {
  const [isExpanded, setIsExpanded] = useState(true);

  return (
    <div style={{
      background: '#1e293b',
      border: '1px solid rgba(255,255,255,0.1)',
      borderRadius: '8px',
      marginBottom: '16px',
      overflow: 'hidden',
    }}>
      <div
        onClick={() => setIsExpanded(!isExpanded)}
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          padding: '12px 16px',
          cursor: 'pointer',
          borderBottom: isExpanded ? '1px solid rgba(255,255,255,0.05)' : 'none',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <span style={{
            display: 'inline-block',
            width: '4px',
            height: '16px',
            borderRadius: '2px',
            background: accentColor,
          }} />
          <h3 style={{ margin: 0, fontSize: '14px', fontWeight: 600, color: '#e2e8f0' }}>{title}</h3>
        </div>
        <span style={{ color: '#64748b', fontSize: '12px' }}>{isExpanded ? '\u25BC' : '\u25B6'}</span>
      </div>
      {isExpanded && (
        <div style={{ padding: '16px' }}>
          <pre style={{
            background: '#0f172a',
            padding: '14px',
            borderRadius: '6px',
            overflow: 'auto',
            fontFamily: 'Monaco, Consolas, monospace',
            fontSize: '12px',
            color: '#cbd5e1',
            whiteSpace: 'pre-wrap',
            wordWrap: 'break-word',
            margin: '0 0 12px',
            maxHeight: '400px',
          }}>
            {content}
          </pre>
          <button
            onClick={() => onCopy(content, section)}
            style={{
              width: '100%',
              padding: '8px',
              borderRadius: '6px',
              border: 'none',
              background: copiedSection === section ? '#22c55e' : '#334155',
              color: copiedSection === section ? 'white' : '#94a3b8',
              fontSize: '12px',
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            {copiedSection === section ? 'Copied!' : 'Copy to Clipboard'}
          </button>
        </div>
      )}
    </div>
  );
}
