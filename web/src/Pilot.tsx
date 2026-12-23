import { useCallback, useEffect, useRef, useState } from "react";
import type { BotEntry, BotParam, ConnStatus, Endpoint, ViewTransform } from "./types";
import { useBack } from "./useBack";
import { useKeepAwake } from "./useKeepAwake";
import { touchConnection, loadOverlaysEnabled, saveOverlaysEnabled } from "./config";
import { usePilot } from "./usePilot";
import { Renderer } from "./Renderer";
import { LogDrawer } from "./LogDrawer";
import { reachSteps } from "./reach";
import { useInteract } from "./useInteract";
import { useStageGestures } from "./useStageGestures";
import { KeyboardBar } from "./KeyboardBar";
import { NO_ZOOM, type Zoom } from "./zoom";
import { StatusLine, type MenuItem } from "./StatusLine";
import { RunChips } from "./RunChips";
import { RunControls } from "./RunControls";
import { Overview } from "./Overview";
import { BotsPage } from "./BotsPage";
import { PickerPage } from "./PickerPage";
import { botNamed, nameInWords } from "./botSetup";
import { YourTurn } from "./YourTurn";
import { useTurn } from "./useTurn";
import { leadCard, statusOf, waiting } from "./status";
import { choosable } from "./runs";

/** What the overlay says while the socket is not live. */
function connectionMessage(status: ConnStatus, closeNote: string | null): string {
  // The relay's own words (offline, busy, the pairing changed) say more than the generic line.
  if (closeNote && status !== "connecting") return closeNote;
  switch (status) {
    case "connecting":
      return "Connecting…";
    case "rejected":
      return "This PC no longer accepts this pairing code. Scan the QR again.";
    case "invalid":
      return "This address cannot be used. Enter it again.";
    default:
      return "Can’t reach this connection — retrying…";
  }
}

interface Props {
  /** The PC picked, or null before one is. */
  endpoint: Endpoint | null;
  pcName: string;
  /** Whether its tab is shown. Hidden, it keeps its connection, its run and what was typed, and asks for no picture. */
  visible: boolean;
  /** Whether the live screen has the whole phone, without the tabs. */
  full: boolean;
  onFull: (full: boolean) => void;
  /** Hears whether any run of the PC waits on the user. */
  onWaits: (waits: boolean) => void;
  /** To the PCs, to open another; this one stays connected until then. */
  onPcs: () => void;
  onDisconnect: () => void;
}

/** The Pilot tab: the runs of one PC, one of them live, and its bots to set up and start. */
export function Pilot({ endpoint, pcName, visible, full, onFull, onWaits, onPcs, onDisconnect }: Props) {
  const {
    status, closeNote, runState, backgroundInput, reason, frameRef, overlaysRef, trace, clearTrace, send, inputKinds,
    notice, runs, shownRun, pick, thumbs, clearThumbs, statuses, answer, ready, setup, showBot, setParam, startBot,
    startedRun, picker, openPicker, picking,
  } = usePilot(endpoint);
  const connected = status === "connected";
  const turn = useTurn(shownRun, statusOf(statuses, shownRun));
  useKeepAwake(connected && visible);
  const someWait = Object.values(statuses).some(waiting);
  useEffect(() => onWaits(someWait), [someWait, onWaits]);
  // The PC grabs and sends no picture for a page nobody looks at. An older one does not know the command, and goes on.
  useEffect(() => {
    if (!connected || visible) return;
    send({ cmd: "watch", on: false });
    return () => send({ cmd: "watch", on: true });
  }, [connected, visible, send]);
  const [keyboard, setKeyboard] = useState(false);
  // Only a host that announced it takes keys gets a keyboard item; an older SDK never says so.
  const takesKeys = inputKinds.includes("key");
  const [logOpen, setLogOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [overview, setOverview] = useState(false);
  // With the connection gone, or nothing to switch to, there is no grid to show.
  const overviewShown = overview && connected && choosable(runs, shownRun);
  const [botsOpen, setBotsOpen] = useState(false);
  // Only a host that told its bots sets any up; without a connection there is none to tell.
  const offersBots = connected && setup.bots !== null;
  /** The parameter open in its own editor. Kept here, as a lost line forgets the bots and the editor waits for it. */
  const [edited, setEdited] = useState<{ bot: BotEntry; param: BotParam } | null>(null);
  const botsShown = botsOpen && offersBots && edited === null;
  const shownRunRef = useRef(shownRun);
  shownRunRef.current = shownRun;

  // Interact ("Touch"): off until asked for, and disarmed when the connection drops — an armed session must not
  // silently survive a reconnect.
  const [interact, setInteract] = useState(false);
  // Unlike Interact, this one is remembered: it is a viewing preference, not a capability that would be
  // dangerous to have silently survive a reconnect.
  const [overlays, setOverlays] = useState(loadOverlaysEnabled);
  const transformRef = useRef<ViewTransform | null>(null);
  const zoomRef = useRef<Zoom>(NO_ZOOM);
  const interactGestures = useInteract(send, transformRef, interact);
  const gestures = useStageGestures(zoomRef, interactGestures, interact);

  // Keys reach the game only through Interact, like taps: disarming closes the keyboard.
  useEffect(() => {
    if (!interact) setKeyboard(false);
  }, [interact]);

  // The server arms per connection, so mirror every local change onto the wire (and re-arm on reconnect).
  // Arming names the run on screen, so a host already showing another refuses it. The run is read through a ref:
  // a change of run must not send the old arming again for the new one.
  useEffect(() => {
    if (status !== "connected") return;
    const run = shownRunRef.current;
    send({ cmd: "interact", on: interact, ...(interact && run !== null ? { run } : {}) });
  }, [status, interact, send]);

  useEffect(() => {
    if (status !== "connected") setInteract(false);
  }, [status]);

  // Armed for one game, never for whichever run takes its place on the screen, nor behind another tab.
  useEffect(() => {
    setInteract(false);
  }, [shownRun, visible]);

  // A wait is done on the bot's screen, so its page arms Touch while it is open; a question has its own field. Not
  // before the host shows that screen, or it refuses. Later, not now: a change of run disarms first (above), and the
  // host is to hear both.
  const byTouch = visible && turn.open && turn.info?.ask === null && ready && !reason;
  useEffect(() => {
    if (!byTouch) return;
    const timer = window.setTimeout(() => setInteract(true));
    return () => {
      window.clearTimeout(timer);
      setInteract(false);
    };
  }, [byTouch, turn.key]);

  useEffect(() => {
    if (!overviewShown) {
      setOverview(false);
      clearThumbs();
    }
  }, [overviewShown, clearThumbs]);

  useEffect(() => {
    setEdited(null);   // it is the last PC's
    if (!endpoint) {
      setLogOpen(false);
      setMenuOpen(false);
    }
  }, [endpoint]);

  // Once a socket actually opens, bump the connection's recency so it sorts to the top of "Recent".
  useEffect(() => {
    if (status === "connected" && endpoint) touchConnection(endpoint);
  }, [status, endpoint]);

  const pickRun = useCallback(
    (run: string) => {
      setInteract(false);
      zoomRef.current = NO_ZOOM;
      pick(run);
    },
    [pick],
  );

  const openBots = (bot: string | null = null) => {
    send({ cmd: "bots" });   // one may have been made or deleted since the phone connected
    showBot(bot);
    setBotsOpen(true);
  };
  const ownBot = botNamed(setup.bots, runs.find((run) => run.id === shownRun)?.bot);
  const closeBots = useCallback(() => {
    picking.leave(null);
    setBotsOpen(false);
  }, [picking]);
  useEffect(() => {
    if (!botsShown) setBotsOpen(false);
  }, [botsShown]);

  /** From a parameter's editor to its bot's page, which asks what the parameters are now. */
  const leaveEditor = () => {
    const bot = edited?.bot;
    setEdited(null);
    picking.close();
    if (bot && offersBots) openBots(bot.id);
    else picking.leave(null);
  };

  // What was started here is what to look at next.
  useEffect(() => {
    if (startedRun === null) return;
    closeBots();
    pickRun(startedRun);
  }, [startedRun, pickRun, closeBots]);

  // Back closes the innermost thing: the menu, a bot's page, the list of bots, the overview, your
  // turn, the keyboard, the log, then the full screen. The connection stays: leaving it is the menu's.
  const somethingOpen = menuOpen || botsShown || overviewShown || turn.open || keyboard || logOpen || full;
  // A parameter's editor has a Back of its own.
  useBack(visible && endpoint !== null && edited === null && somethingOpen, () => {
    if (menuOpen) setMenuOpen(false);
    else if (botsShown && setup.bots?.some(({ id }) => id === setup.bot)) showBot(null);
    else if (botsShown) closeBots();
    else if (overviewShown) setOverview(false);
    else if (turn.open) turn.leave();
    else if (keyboard) setKeyboard(false);
    else if (logOpen) setLogOpen(false);
    else onFull(false);
  });

  if (!endpoint) {
    return (
      <div className="pilot none" hidden={!visible}>
        <p>Open a PC to watch its bots here.</p>
        <button onClick={onPcs}>My PCs</button>
      </div>
    );
  }

  const menu: MenuItem[] = [
    ...(offersBots ? [{ label: "▶ Bots on this PC", run: () => openBots() }] : []),
    {
      label: overlays ? "◎ Overlays on" : "◎ Overlays off",
      on: overlays,
      run: () => {
        saveOverlaysEnabled(!overlays);
        setOverlays(!overlays);
      },
    },
    ...(interact && takesKeys
      ? [{ label: "⌨ Keys", on: keyboard, run: () => setKeyboard(!keyboard) }]
      : []),
    {
      label: `📜 Log${trace.length > 0 ? ` (${trace.length})` : ""}`,
      on: logOpen,
      run: () => setLogOpen(!logOpen),
    },
    { label: "⤢ Fit", run: () => (zoomRef.current = NO_ZOOM) },
    { label: "⏏ Disconnect", run: onDisconnect },
  ];

  return (
    <div className="pilot" hidden={!visible}>
      <div className={turn.open ? "screen with-turn" : "screen"}>
        {turn.open && turn.info && (
          <YourTurn
            key={turn.key}
            info={turn.info}
            bot={runs.find((run) => run.id === shownRun)?.bot ?? ""}
            touch={interact}
            backgroundInput={backgroundInput}
            takesKeys={takesKeys}
            picture={!reason}
            onAnswer={answer}
            send={send}
            onClose={turn.leave}
          />
        )}
        {!turn.open && <StatusLine
          status={status}
          runState={runState}
          reason={reason}
          runs={runs}
          shownRun={shownRun}
          pcName={pcName}
          onPcs={onPcs}
          onPick={pickRun}
          onOverview={() => setOverview(true)}
          menu={menu}
          menuOpen={menuOpen}
          onMenu={setMenuOpen}
        />}
        {!turn.open && connected && <RunChips
          runs={runs}
          shownRun={shownRun}
          statuses={statuses}
          onPick={pickRun}
          onOverview={choosable(runs, shownRun) ? () => setOverview(true) : null}
          onAdd={offersBots ? () => openBots() : null}
        />}

        <div className="stage">
          {/* It draws at every frame of the screen, so not at all behind another tab. */}
          {visible && <Renderer
            frameRef={frameRef}
            overlaysRef={overlaysRef}
            transformRef={transformRef}
            zoomRef={zoomRef}
            interactive={interact}
            overlays={overlays}
            {...gestures}
          />}
          {connected && reason && <div className="no-picture">{reason}</div>}
          {offersBots && runs.length === 0 && !turn.info && (
            <button className="start-a-bot" onClick={() => openBots()}>▶ Start a bot</button>
          )}
          {turn.info && !turn.open && (
            <button className="turn-bar" onClick={turn.reopen}>
              <b>Your turn</b> <span>{leadCard(turn.info)?.waits ? leadCard(turn.info)!.headline : turn.info.ask?.prompt}</span>
            </button>
          )}
          {interact && !turn.open && (
            <div className="touch-badge">
              ✋ Touch controls the PC
              {!backgroundInput && <small>moves the computer’s real cursor</small>}
            </div>
          )}
          {full && !turn.open && (
            <button className="full-exit" aria-label="Leave full screen" onClick={() => onFull(false)}>✕</button>
          )}
          {keyboard && interact && !turn.open && <KeyboardBar send={send} onClose={() => setKeyboard(false)} />}
          {notice && <div className="notice">{notice}</div>}
          {status !== "connected" && (
            <div className="reconnect-overlay">
              <p>{connectionMessage(status, closeNote)}</p>
              {status === "reconnecting" && (
                <ol className="reach-steps">
                  {reachSteps(endpoint).map((step) => (
                    <li key={step}>{step}</li>
                  ))}
                </ol>
              )}
              <button className="switch" onClick={onDisconnect}>Open another PC</button>
            </div>
          )}
          {logOpen && <LogDrawer lines={trace} onClear={clearTrace} onClose={() => setLogOpen(false)} />}
        </div>

        {!turn.open && <RunControls
          connected={connected}
          runState={runState}
          shownRun={shownRun}
          send={send}
          touch={interact}
          onTouch={() => setInteract((v) => !v)}
          onParams={ownBot ? () => openBots(ownBot.id) : null}
          onFull={() => onFull(true)}
        />}
      </div>
      {visible && overviewShown && (
        <Overview
          runs={runs}
          shownRun={shownRun}
          thumbs={thumbs}
          statuses={statuses}
          frameRef={frameRef}
          send={send}
          onPick={(run) => {
            setOverview(false);
            if (run !== shownRun) pickRun(run);
          }}
          onClose={() => setOverview(false)}
        />
      )}
      {/* Kept behind another tab, unlike the pictures: a value being typed is still there on the way back. */}
      {botsShown && (
        <BotsPage
          setup={setup}
          running={runs.map((run) => run.bot)}
          onShow={showBot}
          onSet={(param, value) => setup.bot !== null && setParam(setup.bot, param, value)}
          onEdit={(param) => {
            const bot = setup.bots?.find(({ id }) => id === setup.bot);
            if (bot) setEdited({ bot, param });
          }}
          onStart={() => setup.bot !== null && startBot(setup.bot)}
          onClose={closeBots}
        />
      )}
      {edited && (
        <PickerPage
          key={`${edited.bot.id} ${edited.param.key}`}
          bot={edited.bot.name}
          name={nameInWords(edited.param.name)}
          description={edited.param.description}
          picker={picker}
          picking={picking}
          offline={connected ? null : closeNote && status !== "connecting" ? closeNote : "Not connected. Trying again…"}
          visible={visible}
          onOpen={(size) => openPicker(edited.bot.id, edited.param.key, size)}
          onLeave={leaveEditor}
        />
      )}
    </div>
  );
}
