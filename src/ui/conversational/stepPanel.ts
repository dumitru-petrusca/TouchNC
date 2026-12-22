import {camFileMenu} from './camFileMenu';
import {createJob, LocalJobBridge, removeOriginalJob} from './camJobMove';
import {panel} from '../ui';
import {button} from '../button';
import {Icon, svgIcon} from '../icons';
import {css, cssClass, setToggled} from '../commonStyles';
import {isInchMode} from '../../machine/modal';
import {encodePath, FSFile, FSType, readSdFile, replaceSdFile} from '../../fs/fs';
import {FSDialog} from '../../fs/fsdialog';
import {dropbox, DropboxDialog} from '../../fs/dropboxdialog';
import {DropboxEntry} from '../../fs/dropbox';
import {serverUrl} from '../../http/http';
import {messages} from '../../messages/messages';
import {preferences, TAB_CAM, TAB_PREFERENCES, TAB_PROGRAM, TAB_TOOLS} from '../../config/preferences';
import {machineSettings} from '../../config/machinesettings';
import {DEFAULT_RAPID, formatDuration, RapidRates} from '../../toolpath/jobTime';
import {SimPlayer} from '../../toolpath/simPlayer';
import {SimPanel, simPanelButtonClass} from '../../toolpath/simPanel';
import {materialKc, MoveLoads} from '../../toolpath/cutLoad';
import type {GCodeModel} from '../../toolpath/gcodeModel';
import {connectionChannel, machineProfileChannel, preferencesChannel, tabSelectChannel, toolTableChannel} from '../../events/eventbus';
import {selectTab} from '../tabs';
import {loadGeneratedGCode} from '../program';
import {
  addTool, effectiveToolParams, isEmpty as isToolSlotEmpty, isMeasured as isToolSlotMeasured, refreshTools,
  toolDisplayName, toolTableReported,
} from '../../machine/tools';
import {currentState} from '../../machine/machine';
import {statusReportChannel} from '../../events/eventbus';
import {DialogShell, dialogButton, dialogMessage} from '../../dialog/dialogShell';
import {
  buildStepModel, describeNormal, formatStepArea, formatStepLength, isStepFileName, StepEdge, StepFace, StepModel,
  StepSource, traceEdgeContour,
} from '../../step/stepModel';
import {parseStepBytes} from '../../step/occtLoader';
import {applyModelEdits} from '../../step/occtEditLoader';
import type {EngineResult} from '../../step/occtEditEngine';
import {
  alignEdgeIds, conflictedStepPath, describeEdit, editCountLabel, editFaceIds, EditRequest, editTarget,
  editTargetForSelection, engineEdits, FailedEdit, formatEditFaces, meshLayout, ModelEdit, readModelEdits,
  stripEditsBlock, withEdit, withoutEdit, writeModelEdits,
} from '../../step/modelEdits';
import {buildMeasureItems, describeMeasurement, setupFrame} from '../../step/stepMeasure';
import {SelectionSnapshot, StepViewer3D, StepViewName, StockSolidMesh} from '../../step/stepViewer3d';
import {
  applyCamWriteAction, CamAgentContext, CamWriteAction, CamWriteResult, machineLocked, OFFLINE_TOOL_TABLE,
} from '../../cam/camTools';
import {isOffline, NOT_CONNECTED} from '../../http/connection';
import {CamToolBadge, runCamAgentTurn} from '../../cam/camAgent';
import {
  joinDictationPrefix, LiveTranscribeSession, startLiveTranscribe,
} from '../../cam/liveTranscribe';
import {renderMarkdown} from '../../cam/markdown';
import {
  addSetupCopy, applyMachineFeedsToPlan, emptyPlan, MachiningPlan, operationTypeLabel, PlanOperation, PlanTool,
  removeSetup, withStock, } from '../../cam/machiningPlan';
import {getMachineProfile} from '../../cam/machineProfile';
import {
  CamSetup, CamStock, cloneSetup, describeOrientation, EvaluatedSetup, describeOrigin, evaluateSetup, formatStockSize, isRoundStock, OriginXY, OriginZ, ROTATION_DEGS, UP_AXES,
  MAX_SETUPS, MAX_TILT_DEG, TILT_AXES, tiltDeg, TOO_MANY_SETUPS, UpAxis, Vec3, withIndexWcs,
} from '../../cam/camSetup';
import {originRefOverlay, originRefsBlock, referencedAxes} from './originRefsCard';
import {publishActiveCamSetup} from '../../cam/activeCamSetup';
import {
  CHUCK_DIAMETER_PRESETS_MM, ChuckHolding, ChuckJawCount, ClampFace, DEFAULT_JAW_DEPTH_MM, defaultChuckDiameterForStock,
  defaultChuckJawWidth, defaultJawHeight, describeHolding, fixtureGeometryModel, holdingError, jawBoxesModel,
  jawTangent, SetupHolding, stockExtentAlong, VISE_PRESETS, ViseHolding, viseJaws,
} from '../../cam/camHolding';
import {Numpad, NumpadType} from '../numpad';
import {
  buildContourRequests, CamGenerateOpResult, generateContourGCode,
  opContextOps, OpSimOutcome, requestKey,
  SetupCheckResults, setupOperations, setupPlan, setupVerifyKey, simulatePlanOperations, SUPPORTED_GENERATE_TYPES,
} from '../../cam/camGenerator';
import {generateNativeRequest} from '../../cam/native/nativeCamEngine';
import {inProcessKey, setupStart, startingSolid} from '../../cam/inProcessStock';
import {buildDeviations, planDeviation} from '../../cam/camDeviation';
import type {DeviationVerdict, OpDeviation, PlanDeviation} from '../../cam/camDeviation';
import {
  clearLastCamSession, loadLastCamSession, saveLastCamSession,
} from '../../cam/camStorage';
import {
  bindPlanToToolTable, describeToolDiffs, describeToolGeometry, matchModelTools, ModelTool, ModelToolMatch,
  modelToolsFor, pickModelToolParams, readEmbeddedPlan, replaceModelToolWithTableSlot, ToolTableView,
} from '../../cam/camEmbed';
import {stripCamBlock} from '../../cam/stepCamBlock';
import {contentHash, PlanFileIo, PlanFileSaver, PlanFileTarget} from '../../cam/camPlanFile';
import {
  buildPlanFileDocument, encodePlanFile, planFileName, planFilePath, PLAN_FILE_EXTENSION, readPlanFile, utf8Decode,
  utf8Encode,
} from '../../cam/camPlanDoc';
import {
  clearSetupReview, planReviewItems, rematchSummary, reviewMessage, setupNeedsReview,
} from '../../cam/planRefs';

/** Injectable Live Transcribe starter so UI tests do not need a real microphone or socket. */
let liveTranscribeStarter: typeof startLiveTranscribe = startLiveTranscribe;

export function setLiveTranscribeStarterForTests(starter?: typeof startLiveTranscribe) {
  liveTranscribeStarter = starter ?? startLiveTranscribe;
}

/** A setup tab (the active setup, [R192]) or `Inspect`. */
type CamSubTab = 'setup' | 'inspect';

/** Stock previews kept per selection ([R119], [R133]); simulated stock meshes are large. */
const SIM_CACHE_MAX = 8;

function camSimRapidRates(): RapidRates {
  const rate = (axis: string) => {
    const v = machineSettings.getOrDefault(`/axes/${axis}/max_rate_mm_per_min`, DEFAULT_RAPID);
    return v > 0 ? v : DEFAULT_RAPID;
  };
  return {x: rate('x'), y: rate('y'), z: rate('z')};
}

/** A tool-table change waiting for the user's Apply/Cancel ([R105]). */
interface WriteCard {
  action: CamWriteAction
  status: 'pending' | 'applying' | 'applied' | 'cancelled' | 'error'
  error?: string
  resolve: (r: CamWriteResult) => void
}

interface ChatTurn {
  question: string
  toolsUsed: CamToolBadge[]
  cards: WriteCard[]
  pending: boolean
  answer?: string
  error?: string
}

/**
 * The CAM tab's content ([U61]–[U66], [R96]–[R105]); camPage.ts lays it out:
 *  - Left/center: interactive OpenCascade STEP 3D model viewport with multi-face (cyan) and
 *    multi-edge (orange) selection highlighting.
 *  - Top bar (`fileBar`): Open and Move menus.
 *  - Right column: `Assistant` (Gemini AI agent with internal
 *    geometry, measurement, selection, and viewport tools) and `Inspect` (model, face/edge, parts).
 */
export class StepPanel {
  /** Right-hand assistant & inspector column (#step-setup). */
  readonly setup = panel('step-setup', setupClass)
  /** Open and Move menus, for the CAM tab's top bar (#cam-file-bar). */
  readonly fileBar: HTMLElement
  /** Left/center 3D viewport container (#step-preview-3d). */
  readonly previewElement: HTMLElement

  private readonly holder = panel('', holderClass)
  private readonly titleEl = panel('step-title', titleClass, 'CAM')
  private readonly alertEl = panel('step-alert', alertClass, '')
  private readonly hoverEl = panel('step-hover', hoverLabelClass, '')
  /** The simulation panel `#step-sim-bar`: the Program tab's panel with Stock, Toolpath and Back to model ([U80], [R170]). */
  private readonly simPanel: SimPanel
  private readonly simBarEl: HTMLElement
  private readonly simStockBtn: HTMLButtonElement
  private readonly simPathsBtn: HTMLButtonElement
  private simOutcomeKey?: string
  /** Cutting loads computed for simulated programs, so a cached preview shows them at once ([R171]). */
  private readonly simLoads = new WeakMap<GCodeModel, MoveLoads>()
  private readonly emptyEl: HTMLElement
  private readonly loadingEl = panel('step-loading', loadingClass, '')
  private readonly fileInput: HTMLInputElement
  private readonly openMenu: ReturnType<typeof camFileMenu>
  private readonly moveMenu: ReturnType<typeof camFileMenu>
  private readonly moveSdBtn: HTMLButtonElement
  private readonly moveLocalBtn: HTMLButtonElement
  private moveTask?: Promise<void>
  private moving = false
  private moveInterrupted = false
  private moveUsesSd = false
  private readonly sessionWrites = new Set<Promise<boolean>>()
  private readonly openSdBtn: HTMLButtonElement
  private readonly clearBtn: HTMLButtonElement
  /** Download the plan file, when it cannot be written next to the STEP file ([R144]). */
  private readonly downloadBtn: HTMLButtonElement
  /** Run live stock-removal simulation for the active setup, in the top bar ([R158]). */
  private readonly simulateBtn: HTMLButtonElement
  /** Verify gouges & leftover material on demand, in the top bar ([R146]). */
  private readonly verifyBtn: HTMLButtonElement
  /** Opens the active setup's Workholding dialog, next to Post ([U90], [R191], [R192]). */
  private readonly workholdingBtn: HTMLButtonElement
  /** Post G-code for the active setup, in the setup tab's header ([R116], [R192]). */
  private readonly generateBtn: HTMLButtonElement
  /** Three-button action row in the setup tab's header: Setup, Workholding, Post ([U69], [U90], [R192]). */
  private readonly setupHeaderActionsEl: HTMLElement
  /** Opens the shared stock dialog (#step-stock on the 3D toolbar, [R195]). */
  private readonly stockBtn: HTMLButtonElement
  private readonly edgesToolbarBtn: HTMLButtonElement
  private readonly edgesBtn: HTMLButtonElement
  private readonly axesBtn: HTMLButtonElement

  // Right-column sub-tabs: one per setup, then Inspect ([R192])
  private readonly subTabsEl = panel('cam-sub-tabs', subTabsClass)
  /** The setup tabs, scrolling sideways when they do not fit; `Inspect` stays in view beside them. */
  private readonly setupTabsEl = panel('', setupTabsClass)
  private setupTabBtns: HTMLButtonElement[] = []
  private readonly inspectTabBtn: HTMLButtonElement
  /** The setup tab's borderless header: Setup, Workholding, Post buttons ([R192]). */
  private readonly setupHeaderEl = panel('cam-setup-header', setupHeaderClass)
  /** Active setup's orientation/origin/add/remove editor, shown inside `#cam-setup-dialog` ([U69], [R114]). */
  private readonly setupPane = panel('cam-setup-pane', setupPaneClass)
  /** Open per-setup Setup dialog (`#cam-setup-dialog`), or undefined when closed ([U69], [R192]). */
  private setupDialog?: { shell: DialogShell, body: HTMLElement }
  /**
   * The active setup tab's starting solid ([R190], [R193]) for the earlier setups' content key: drawn
   * instead of the placed shared stock once computed; `message` is [M28] when it fell back.
   */
  private readonly startSolids = new Map<string, { pending: boolean, mesh?: StockSolidMesh, message?: string }>()
  /** The model the cached starting solids belong to, and the entry the shown setup tab uses. */
  private startSolidModel?: StepModel
  private startSolidShown?: string
  /** The shared stock dialog's body while it is open ([U87], [R195]). */
  private stockDialog?: { shell: DialogShell, body: HTMLElement }
  /** The per-setup workholding dialog's body while it is open ([U90], [R191]). */
  private workholdingDialog?: { shell: DialogShell, body: HTMLElement }
  /** Inline validation message for the Workholding dialog ([U90], [R191]). */
  private workholdingError?: string
  /** The setup tab: header and the setup's operation cards. */
  private readonly planPane = panel('cam-plan-pane', planPaneClass)
  private readonly planContentEl = panel('cam-plan-content', planContentClass)
  private planListEl?: HTMLElement
  private readonly inspectPane = panel('cam-inspect-pane', inspectPaneClass)
  private readonly detailsEl = panel('step-details', detailsClass)
  private readonly infoEl = panel('step-info', cardClass)
  private readonly faceInfoEl = panel('step-face-info', cardClass)
  private readonly partsEl = panel('step-parts', cardClass)

  // Compact Assistant dock under the tabs, on every sub-tab ([U66], [R100], [R192])
  private readonly assistantDockEl = panel('cam-assistant-dock', assistantDockClass)
  private readonly noKeyEl: HTMLElement
  private readonly chatActiveEl = panel('cam-chat-active', chatActiveClass)
  private readonly selectionBarEl = panel('cam-selection-bar', selectionBarClass)
  private readonly agentCardsEl = panel('cam-agent-cards', agentCardsClass)
  private readonly agentStatusEl = panel('cam-agent-status', agentStatusClass)
  private readonly agentReplyEl = panel('cam-agent-reply', agentReplyClass)
  private readonly chatInput: HTMLTextAreaElement
  private readonly chatMicBtn: HTMLButtonElement
  private readonly chatSendBtn: HTMLButtonElement
  private readonly chatClearBtn: HTMLButtonElement

  private viewer?: StepViewer3D
  private viewerError?: string
  private model?: StepModel
  private stepBytes?: Uint8Array
  /** Where the plan is saved back to ([R140]-[R144]) and its saver for the current file. */
  private fileTarget: PlanFileTarget = {kind: 'none'}
  private fileSource?: { fileName: string, source: StepSource, sourcePath?: string, rev?: string, bytes: Uint8Array, sdOrigin?: string, protectPlan?: boolean }
  private planFile?: PlanFileSaver
  /**
   * The model as exported, before model edits ([R251]); `model` is it with the edits applied. The
   * edit list as stored in the STEP file ([R252]), the stored edits the shown model lacks ([R253]),
   * and the saver of the STEP file's edit block.
   */
  private baseModel?: StepModel
  private edits: ModelEdit[] = []
  private failedEdits: FailedEdit[] = []
  private editsBusy = false
  private stepSaver?: PlanFileSaver
  /** The current plan file's bytes (built lazily); undefined while the file has no plan ([R240]). */
  private planBytes?: () => Uint8Array
  private restoredLastSession = false
  private selectedFaces: StepFace[] = []
  private selectedEdges: StepEdge[] = []
  private partVisible: boolean[] = []
  private showEdges = true
  private showAxes = true
  private loading = false
  private loadToken = 0
  private active = false
  private subTab: CamSubTab = 'setup'
  private plan: MachiningPlan = emptyPlan()
  private activeSetupName = 'Setup 1'
  private selectedOpIds = new Set<number>()
  private simActive = false
  private simShowPaths = false
  private simShowStock = true
  private simToken = 0
  /**
   * Stock previews per selection ([R119]), keyed by the selection's generation request payloads so they
   * survive unrelated plan edits ([R133]); least recently used first, at most SIM_CACHE_MAX (meshes
   * are big). `verifyKey` is the setup's verification key when the outcome carries its verdicts.
   */
  private readonly simCache = new Map<string, { outcome: Extract<OpSimOutcome, { ok: true }>, verifyKey?: string }>()
  /** Verification results per setup with the key they were computed for ([R126], [R127], [R133]). */
  private readonly setupChecks = new Map<string, SetupCheckResults & { key: string }>()
  /** Per-plan memo of each setup's current verification key and rebuilt verdicts. */
  private verifyMemo = new Map<string, { key?: string, deviations?: { ops: Map<number, OpDeviation>, plan: PlanDeviation } }>()
  /** Estimated run times ("HH:MM:SS") per operation, keyed by single-op requestKey ([R108], [R133]). */
  private readonly opCycleTimes = new Map<string, string>()
  /** Per-plan memo of each operation's single-op requestKey. */
  private opKeyMemo = new Map<number, string | undefined>()
  private cycleTimeToken = 0
  private generating = false
  private verifying = false
  private verifyToken = 0
  private planStatus?: { kind: 'info' | 'error', text: string }

  // AI assistant session state (keeps context via previousInteractionId, shows only latest status)
  private chatTurns: ChatTurn[] = []
  private replyExpanded = false
  private previousInteractionId?: string
  private chatInFlight = false
  private chatAbort?: AbortController

  // Live streaming voice dictation state ([R264])
  private readonly chatPlaceholder = 'Ask the assistant to plan, edit ops, set origin, or select features\u2026'
  private dictationState: 'idle' | 'connecting' | 'listening' | 'stopping' = 'idle'
  private dictationSession?: LiveTranscribeSession
  private micController?: AbortController
  private dictationPrefix = ''
  private dictationToken = 0

  constructor() {
    this.alertEl.style.display = 'none';
    this.hoverEl.style.display = 'none';
    this.loadingEl.style.display = 'none';

    this.simStockBtn = button('step-sim-stock', 'Stock', 'Show or hide the simulated stock', () => {
      this.simShowStock = !this.simShowStock;
      setToggled(this.simStockBtn, this.simShowStock);
      this.viewer?.setSimulatedStockVisible(this.simShowStock);
    }, '', simPanelButtonClass);
    setToggled(this.simStockBtn, this.simShowStock);
    this.simPathsBtn = button('step-sim-paths', 'Toolpath', 'Show or hide cutting toolpath lines', () => {
      this.simShowPaths = !this.simShowPaths;
      setToggled(this.simPathsBtn, this.simShowPaths);
      this.viewer?.setSimulatedPathsVisible(this.simShowPaths);
    }, '', simPanelButtonClass);
    setToggled(this.simPathsBtn, this.simShowPaths);
    const simBackBtn = button('step-sim-back', 'Back to model', 'Return to the STEP CAD model view',
        () => this.exitOpSimulation(true), '', simPanelButtonClass);
    this.simPanel = new SimPanel({
      idPrefix: 'step-',
      getViewer: () => this.viewer,
      extraButtons: [this.simStockBtn, this.simPathsBtn, simBackBtn],
      onLoads: (model, loads) => this.simLoads.set(model, loads),
    });
    this.simPanel.setShown(false);
    this.simBarEl = this.simPanel.element;

    this.emptyEl = panel('step-empty', emptyClass, [
      panel('', emptyTitleClass, 'Open a .step or .stp file'),
      panel('', emptyHintClass, 'Choose a local file, browse the SD card or Dropbox, or drop a STEP file here'),
    ]);

    const infoOverlay = panel('', infoOverlayClass, [this.titleEl, this.alertEl]);

    const viewBtn = (id: string, title: string, icon: Icon, view: StepViewName) =>
        button(id, svgIcon(icon, '22px', '22px'), title, () => this.viewer?.setView(view), '', toolBtnClass);
    const fitBtn = button('step-view-fit', svgIcon(Icon.fitView, '22px', '22px'), 'Zoom to fit',
        () => this.viewer?.fit(), '', toolBtnClass);
    this.edgesToolbarBtn = button('step-toggle-edges', '', 'Show B-rep edges',
        () => this.setShowEdges(!this.showEdges), '', toolBtnClass);
    this.edgesToolbarBtn.innerHTML = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8">${EDGES_ICON}</svg>`;
    setToggled(this.edgesToolbarBtn, this.showEdges);
    this.stockBtn = button('step-stock', 'Stock', 'Edit the stock shared by all setups',
        () => this.openStockDialog(), '', stockToolBtnClass);

    const toolbar = panel('step-toolbar', toolbarClass, [
      viewBtn('step-view-top', 'Top view', Icon.viewTop, 'top'),
      viewBtn('step-view-front', 'Front view', Icon.viewFront, 'front'),
      viewBtn('step-view-right', 'Right view', Icon.viewRight, 'right'),
      viewBtn('step-view-iso', 'Isometric view', Icon.viewIso, 'iso'),
      fitBtn,
      this.edgesToolbarBtn,
      this.stockBtn,
    ]);

    this.previewElement = panel('step-preview-3d', rootClass, [
      this.holder,
      this.emptyEl,
      this.loadingEl,
      infoOverlay,
      toolbar,
      this.hoverEl,
      this.simBarEl,
    ]);
    this.previewElement.style.display = 'none';
    this.wireDragAndDrop();

    // Top open/clear row
    this.fileInput = document.createElement('input');
    this.fileInput.id = 'step-file-input';
    this.fileInput.type = 'file';
    // a .touchnc picked with the STEP file is its plan file in a plain browser ([R242])
    this.fileInput.accept = `.step,.stp,.STEP,.STP,${PLAN_FILE_EXTENSION}`;
    this.fileInput.multiple = true;
    this.fileInput.style.display = 'none';
    this.fileInput.onchange = () => {
      const files = [...(this.fileInput.files ?? [])];
      this.fileInput.value = '';
      this.loadLocalFiles(files);
    };

    const openLocalBtn = button('step-open-local', 'Local', 'Open a STEP file from this device', () => this.fileInput.click());
    this.openSdBtn = button('step-open-sd', 'SD Card', OPEN_SD_TITLE, () => this.openSdDialog());
    const openDropboxBtn = button('step-open-dropbox', 'Dropbox', 'Browse STEP files in your Dropbox',
        () => this.openDropboxDialog());
    this.clearBtn = button('step-clear', 'Close', 'Close the current STEP model', () => this.clear());
    this.downloadBtn = button('step-download', 'Download', 'Download the CAM plan file (<name>.touchnc)',
        () => this.downloadWithPlan());
    this.openMenu = camFileMenu('step-open', 'Open',
        [openDropboxBtn, this.openSdBtn, openLocalBtn, this.downloadBtn, this.clearBtn], openPrimaryBtnClass);
    const move = (dest: StepSource, text: string) => button(`step-move-${dest}`, text,
        `Move the STEP and CAM plan to ${text}`, () => this.beginMove(dest));
    this.moveSdBtn = move('sd', 'SD Card');
    this.moveLocalBtn = move('local', 'Local');
    this.moveMenu = camFileMenu('step-move', 'Move',
        [move('dropbox', 'Dropbox'), this.moveSdBtn, this.moveLocalBtn], openActionBtnClass);
    connectionChannel.register(() => this.syncFileMenus(), 'cam-files');
    toolTableChannel.register(() => this.rebindPlanTools(), 'cam-tool-table');
    machineProfileChannel.register(() => {
      if (this.stockDialog) this.renderStockDialog();
    }, 'cam-machine-profile');

    this.simulateBtn = button('cam-plan-simulate', 'Simulate', 'Animate stock removal for the active setup',
        () => this.simulateActiveSetup(), '', simulateBtnClass);
    this.verifyBtn = button('cam-plan-verify', 'Verify', 'Check gouges and leftover material for all supported operations',
        () => void this.verifyPlan(), '', verifyBtnClass);
    this.workholdingBtn = button('cam-setup-workholding', 'Workholding', 'Configure workholding for this setup',
        () => this.openWorkholdingDialog(), '', workholdingBtnClass);
    this.generateBtn = button('cam-plan-generate', 'Post', 'Post G-code and open in Program',
        () => void this.generateGCode(), '', generateBtnClass);
    this.setupHeaderActionsEl = panel('cam-setup-header-actions', setupHeaderActionsClass,
        [this.workholdingBtn, this.generateBtn]);
    const rightGroup = panel('', fileBarRightClass, [this.simulateBtn, this.verifyBtn]);

    this.fileBar = panel('cam-file-bar', fileBarClass,
        [this.openMenu.element, this.moveMenu.element, rightGroup, this.fileInput]);
    // Electron asks before closing the window so the plan is saved first ([R143], [C3]).
    getStepFileBridge()?.onFlushBeforeClose?.(() => this.flushBeforeQuit());

    // Sub-tabs: one per setup (rendered with the plan), then Inspect ([R192])
    this.inspectTabBtn = button('cam-tab-inspect', 'Inspect', 'Model bounds, faces, edges, and parts',
        () => this.setSubTab('inspect'), '', subTabBtnClass);
    this.renderSubTabs();

    // Inspect pane
    this.edgesBtn = button('step-edges-btn', 'Edges', 'Show B-rep face boundary edges',
        () => this.setShowEdges(!this.showEdges), '', displayToggleBtnClass);
    this.axesBtn = button('step-axes-btn', 'Axes', 'Show origin XYZ axes',
        () => this.setShowAxes(!this.showAxes), '', displayToggleBtnClass);
    setToggled(this.edgesBtn, this.showEdges);
    setToggled(this.axesBtn, this.showAxes);
    const displayRow = panel('', displayRowClass, [this.edgesBtn, this.axesBtn]);
    this.detailsEl.replaceChildren(this.faceInfoEl, this.infoEl, this.partsEl);
    this.inspectPane.replaceChildren(this.detailsEl, displayRow);

    // Assistant dock (under the Plan list)
    const openPrefsBtn = button('cam-open-prefs', 'Open Preferences', 'Open Preferences to enter your Gemini API key',
        () => selectTab(TAB_PREFERENCES), '', setupSmallBtnClass);
    this.noKeyEl = panel('cam-no-key', noKeyBarClass, [
      panel('', noKeyTextClass, 'Gemini API key required'),
      openPrefsBtn,
    ]);

    this.chatInput = document.createElement('textarea');
    this.chatInput.id = 'cam-chat-input';
    this.chatInput.rows = 2;
    this.chatInput.placeholder = this.chatPlaceholder;
    this.chatInput.className = chatInputClass.name;
    this.chatInput.addEventListener('keydown', ev => {
      if (ev.key == 'Enter' && !ev.shiftKey) {
        ev.preventDefault();
        void this.submitInput();
      }
    });

    this.chatMicBtn = button('cam-chat-mic', svgIcon(Icon.mic, '22px', '22px'), 'Dictate prompt',
        () => void this.toggleDictation(), '', chatMicBtnClass);
    this.chatMicBtn.setAttribute('aria-label', 'Dictate prompt');
    this.chatMicBtn.setAttribute('aria-pressed', 'false');
    this.chatMicBtn.dataset.state = 'idle';

    this.chatSendBtn = button('cam-chat-send', 'Send', 'Send message to CAM assistant', () => {
      if (this.chatInFlight) {
        this.abortChat();
      } else {
        void this.submitInput();
      }
    }, '', chatSendBtnClass);
    this.chatClearBtn = button('cam-chat-clear', 'Clear', 'Reset assistant session',
        () => this.clearChat(), '', chatClearBtnClass);

    const composer = panel('cam-chat-composer', composerClass, [
      this.chatInput,
      this.chatMicBtn,
      panel('', composerActionsClass, [this.chatSendBtn, this.chatClearBtn]),
    ]);

    this.agentCardsEl.style.display = 'none';
    this.agentStatusEl.style.display = 'none';
    this.agentReplyEl.style.display = 'none';

    this.chatActiveEl.replaceChildren(
        this.agentCardsEl, this.agentStatusEl, this.agentReplyEl, composer,
    );
    this.assistantDockEl.replaceChildren(this.selectionBarEl, this.noKeyEl, this.chatActiveEl);
    this.planPane.replaceChildren(this.setupHeaderEl, this.planContentEl);

    this.setup.replaceChildren(this.subTabsEl, this.planPane, this.inspectPane, this.assistantDockEl);
    this.setup.style.display = 'none';

    preferencesChannel.register(() => this.renderChatPanel(), 'step-panel');
    tabSelectChannel.register(e => {
      this.openMenu.close();
      this.moveMenu.close();
      if (e.tabId != TAB_CAM && this.dictationState != 'idle') this.abortDictation();
    }, 'cam-dictation');
    statusReportChannel.register(e => {
      if (e.nameChanged()) this.syncFileMenus();
      if (this.dictationState != 'idle' && machineLocked()) this.abortDictation();
    }, 'cam-dictation-lock');
    this.syncSubTabs();
    this.renderState();
  }

  setVisible(visible: boolean) {
    const wasHidden = !this.active;
    this.active = visible;
    this.previewElement.style.display = visible ? '' : 'none';
    this.setup.style.display = visible ? '' : 'none';
    this.fileBar.style.display = visible ? '' : 'none';
    if (visible && wasHidden) {
      this.activate();
    } else if (!visible) {
      this.simPanel.player.pause();
      this.abortDictation();
    }
  }

  /**
   * The page is shown (its tab was selected): creates the 3D viewer once its holder is in the page,
   * and fits it to the current size.
   */
  activate() {
    this.active = true;
    this.renderChatPanel();
    if (!this.restoredLastSession && !this.model && !this.loading) {
      this.restoredLastSession = true;
      void this.restoreLastSession();
    }
    requestAnimationFrame(() => {
      if (!this.active) {
        return;
      }
      const created = !this.viewer;
      const viewer = this.ensureViewer();
      if (viewer) {
        viewer.resize();
        if (created && this.model) {
          viewer.setModel(this.model);
          this.partVisible.forEach((vis, i) => {
            if (!vis) viewer.setPartVisible(i, false);
          });
          this.syncSetupOverlay();
        }
      }
    });
  }

  /** Re-formats units (mm/in) when controller modal units change without re-parsing. */
  refresh() {
    this.renderState();
  }

  /** Clears the current model, cancels any in-flight load, and restores the empty prompt. */
  clear() {
    if (this.moving) return;
    ++this.loadToken;
    this.abortDictation();
    this.restoredLastSession = true;
    this.loading = false;
    this.verifying = false;
    ++this.verifyToken;
    this.closePlanFile();
    this.simCache.clear();
    this.setupChecks.clear();
    this.opCycleTimes.clear();
    this.opKeyMemo.clear();
    ++this.cycleTimeToken;
    this.exitOpSimulation(true);
    this.startSolids.clear();
    this.startSolidShown = undefined;
    this.model = undefined;
    this.baseModel = undefined;
    this.edits = [];
    this.failedEdits = [];
    this.stepBytes = undefined;
    this.fileTarget = {kind: 'none'};
    this.fileSource = undefined;
    this.planBytes = undefined;
    this.selectedFaces = [];
    this.selectedEdges = [];
    this.partVisible = [];
    this.previousInteractionId = undefined;
    this.setPlan(emptyPlan(), false);
    this.hideAlert();
    this.viewer?.setModel(undefined);
    this.renderState();
    void clearLastCamSession();
  }

  /** Selects a single face by 1-based ID (or clears selection when undefined). */
  selectFace(faceId: number | undefined) {
    this.applyFaceSelection(faceId == undefined ? [] : [faceId], 'replace', false);
  }

  private setSubTab(tab: CamSubTab) {
    this.subTab = tab;
    if (tab != 'setup' && (this.simActive || this.viewer?.isSimulatedStockActive())) {
      this.exitOpSimulation(true);
    }
    this.syncSubTabs();
    this.syncSetupOverlay();
  }

  /** Selecting a setup tab makes that setup active and shows it in its work frame ([R192], [R193]). */
  private selectSetupTab(name: string) {
    if (name != this.activeSetupName && (this.simActive || this.viewer?.isSimulatedStockActive())) {
      this.exitOpSimulation(true);
    }
    this.subTab = 'setup';
    if (name != this.activeSetupName) {
      this.selectSetup(name);
    } else {
      this.syncSetupOverlay();
      this.renderSetup();
    }
    this.syncSubTabs();
  }

  /** One tab per setup (`Setup 2`; `S2` from four setups), then `Inspect` ([R192]). */
  private renderSubTabs() {
    const setups = this.plan.setups;
    const compact = setups.length > 3;
    this.setupTabBtns = setups.map((s, i) => {
      const full = `${s.name} (${s.wcs})`;
      const b = button(`cam-tab-setup-${i + 1}`, compact ? `S${i + 1}` : s.name,
          `${full}: its operations, orientation and origin`, () => this.selectSetupTab(s.name), '', subTabBtnClass);
      b.dataset.setup = s.name;
      return b;
    });
    this.setupTabsEl.replaceChildren(...this.setupTabBtns);
    this.subTabsEl.replaceChildren(this.setupTabsEl, this.inspectTabBtn);
    this.syncSubTabs();
  }

  private syncSubTabs() {
    const active = this.activeSetup()?.name;
    for (const b of this.setupTabBtns) {
      setToggled(b, this.subTab == 'setup' && b.dataset.setup == active);
      b.dataset.active = String(b.dataset.setup == active);  // the last selected setup, also under Inspect
    }
    setToggled(this.inspectTabBtn, this.subTab == 'inspect');
    this.planPane.style.display = this.subTab == 'setup' ? '' : 'none';
    this.inspectPane.style.display = this.subTab == 'inspect' ? '' : 'none';
    // with many setups the bar scrolls sideways: keep the selected tab in view
    const bar = this.setupTabsEl;
    const selected = this.setupTabBtns.find(b => b.dataset.setup == active);
    if (selected && bar.scrollWidth > bar.clientWidth) {
      const left = selected.offsetLeft, right = left + selected.offsetWidth;
      if (left < bar.scrollLeft) bar.scrollLeft = left;
      else if (right > bar.scrollLeft + bar.clientWidth) bar.scrollLeft = right - bar.clientWidth;
    }
  }

  // ---- File loading

  /**
   * Opens files picked or dropped from this device: the first STEP file, with a `.touchnc` among
   * them as its plan file in a plain browser ([R242]).
   */
  private loadLocalFiles(files: File[]) {
    const step = files.find(f => isStepFileName(f.name));
    if (!step) {
      if (files[0]) this.reportError(`Unsupported file "${files[0].name}" (expected .step or .stp)`);
      return;
    }
    const want = planFileName(step.name).toLowerCase();
    const plans = files.filter(f => f.name.toLowerCase().endsWith(PLAN_FILE_EXTENSION));
    const companion = plans.find(f => f.name.toLowerCase() == want) ?? (plans.length == 1 ? plans[0] : undefined);
    void this.loadLocalFile(step, companion);
  }

  /** Opens a local browser `File` object (from file input or drag-and-drop), with an optional plan file. */
  loadLocalFile(file: File, companionPlan?: File): Promise<void> {
    if (this.moving) return Promise.resolve();
    if (!isStepFileName(file.name)) {
      this.reportError(`Unsupported file "${file.name}" (expected .step or .stp)`);
      return Promise.resolve();
    }
    this.restoredLastSession = true;
    const token = ++this.loadToken;
    this.startLoading(`Reading ${file.name}\u2026`);
    // Electron: the file's real path, so its plan file can be read and saved next to it ([R140], [R242])
    const bridge = getStepFileBridge();
    const pathPromise: Promise<string> = bridge?.grantFile ? bridge.grantFile(file).catch(() => '') : Promise.resolve('');
    // a pending save of the current file is written before any file is read again
    const flushed = Promise.all([this.planFile?.flush('close'), this.stepSaver?.flush('close')]);
    return Promise.all([readFileBytes(flushed.then(() => file)), pathPromise])
        .then(async ([bytes, path]) => {
          const planFile = path ? await readLocalPlanFile(path)
              : companionPlan ? await readCompanionPlan(companionPlan) : undefined;
          return this.parseAndDisplay(token, bytes, file.name, 'local', path || undefined, {planFile});
        })
        .catch(err => this.handleLoadFailure(token, file.name, err));
  }

  /** Downloads and loads a STEP file from the FluidNC SD card, with its plan file ([R242]). */
  loadFromSD(file: FSFile): Promise<void> {
    if (this.moving) return Promise.resolve();
    if (!isStepFileName(file.name)) {
      this.reportError(`Unsupported file "${file.name}" (expected .step or .stp)`);
      return Promise.resolve();
    }
    this.restoredLastSession = true;
    const token = ++this.loadToken;
    const stepPath = file.path.replace(/\/{2,}/g, '/');
    this.startLoading(`Downloading ${file.name}\u2026`);
    const flushed = Promise.all([this.planFile?.flush('close'), this.stepSaver?.flush('close')]);
    return flushed
        .then(() => fetch(serverUrl(`/SD${encodePath(stepPath)}`), {cache: 'no-store'}))
        .then(res => {
          if (!res.ok) {
            throw new Error(`HTTP ${res.status} ${res.statusText}`.trim());
          }
          return res.arrayBuffer();
        })
        .then(async buf => this.parseAndDisplay(token, new Uint8Array(buf), file.name, 'sd', stepPath,
            {planFile: await readSdPlanFile(stepPath)}))
        .catch(err => this.handleLoadFailure(token, file.path, err));
  }

  /**
   * Downloads and loads a STEP file from Dropbox with its plan file, keeping the plan file's rev for
   * the rev-checked saves ([R175], [R176], [R242]).
   */
  loadFromDropbox(entry: DropboxEntry): Promise<void> {
    if (this.moving) return Promise.resolve();
    if (!isStepFileName(entry.name)) {
      this.reportError(`Unsupported file "${entry.name}" (expected .step or .stp)`);
      return Promise.resolve();
    }
    this.restoredLastSession = true;
    const token = ++this.loadToken;
    this.startLoading(`Downloading ${entry.name}\u2026`);
    const flushed = Promise.all([this.planFile?.flush('close'), this.stepSaver?.flush('close')]);
    return flushed
        .then(() => dropbox.download(entry.path))
        .then(async d => this.parseAndDisplay(token, d.bytes, d.name, 'dropbox', d.path,
            {rev: d.rev, planFile: await readDropboxPlanFile(d.path)}))
        .catch(err => this.handleLoadFailure(token, entry.path, err));
  }

  private async restoreLastSession(): Promise<void> {
    const token = this.loadToken;
    const session = await loadLastCamSession();
    if (!session || token != this.loadToken || this.model || this.loading) {
      return;
    }
    this.startLoading(`Restoring ${session.fileName}\u2026`);
    try {
      let {bytes, rev} = session;
      // the session copy holds the latest plan ([R120]); without one, a legacy block in the STEP bytes
      let planFile: PlanFileSource = {
        path: session.planPath ?? (session.sourcePath && session.source != 'local' ? planFilePath(session.sourcePath) : undefined),
        bytes: session.planText != undefined ? utf8Encode(session.planText) : undefined,
        rev: session.planRev,
        known: session.planKnown,
      };
      if (session.source == 'local' && session.sourcePath && !session.planPath) {
        planFile.path = planFilePath(session.sourcePath);
      }
      if (session.source == 'dropbox' && session.sourcePath && !session.pendingSave) {
        // a newer version in Dropbox replaces the cached copy; offline, the cached copy is used ([R177])
        const fresh = await freshDropboxCopy(session.sourcePath, session.rev);
        if (token != this.loadToken) return;
        if (fresh) ({bytes, rev} = fresh);
        const freshPlan = planFile.path ? await freshDropboxCopy(planFile.path, session.planRev) : undefined;
        if (token != this.loadToken) return;
        if (freshPlan) planFile = {path: planFile.path, bytes: freshPlan.bytes, rev: freshPlan.rev, known: contentHash(freshPlan.bytes)};
      }
      // the STEP file as last read or written, and whether its edit block still has to be saved ([R252])
      const stepPending = session.stepPending === true && bytes === session.bytes;
      const stepKnown = bytes !== session.bytes ? contentHash(bytes) : session.stepKnown ?? (stepPending ? undefined : contentHash(bytes));
      await this.parseAndDisplay(token, bytes, session.fileName, session.source, session.sourcePath,
          {fromRestore: true, pendingSave: session.pendingSave === true, rev, planFile, stepPending, stepKnown, sdOrigin: session.sdOrigin});
    } catch {
      if (token == this.loadToken) {
        this.loading = false;
        this.renderState();
      }
      void clearLastCamSession();
    }
  }

  private openSdDialog() {
    if (isOffline()) return;
    new FSDialog(FSType.SDCard, file => {
      void this.loadFromSD(file);
    }, f => isStepFileName(f.name));
  }

  private openDropboxDialog() {
    new DropboxDialog(entry => void this.loadFromDropbox(entry));
  }

  private async parseAndDisplay(
      token: number,
      bytes: Uint8Array,
      fileName: string,
      source: StepSource,
      sourcePath?: string,
      opts: {
        fromRestore?: boolean, pendingSave?: boolean, rev?: string, planFile?: PlanFileSource,
        stepPending?: boolean, stepKnown?: string, sdOrigin?: string
      } = {},
  ) {
    if (token != this.loadToken) {
      return;
    }
    if (bytes.byteLength == 0) {
      throw new Error('STEP file is empty');
    }
    // the model's identity ignores a legacy CAM block and the model edit block ([R137], [R252])
    const geometry = stripCamBlock(stripEditsBlock(bytes));
    const onStatus = (status: string) => {
      if (token == this.loadToken) {
        this.loadingEl.textContent = status;
      }
    };
    const raw = await parseStepBytes(geometry, onStatus);
    if (token != this.loadToken) {
      return;
    }
    const base = buildStepModel(raw, fileName, source, sourcePath);
    // stored model edits are applied before the plan file is read ([R253])
    let model = base;
    let edits: ModelEdit[] = [];
    let failedEdits: FailedEdit[] = [];
    const stored = readModelEdits(bytes);
    if (stored.status == 'invalid') {
      messages.warning(`${fileName}: model edits not applied: ${stored.reason}`);
    } else if (stored.status == 'ok' && stored.edits.length) {
      edits = stored.edits;
      onStatus('Applying model edits\u2026');
      const applied = await this.computeEdited(geometry, base, edits, onStatus);
      if (token != this.loadToken) {
        return;
      }
      model = applied.model;
      failedEdits = applied.failed;
      if (failedEdits.length) {
        messages.warning(`${fileName}: ${failedEdits.length} model ${failedEdits.length == 1 ? 'edit' : 'edits'} not applied: ${failedEdits[0].reason}`);
      }
    }
    const planSrc = opts.planFile ?? {};
    const planName = planFileName(planSrc.path ?? fileName);
    // the plan file wins over a legacy block in the STEP file ([R242], [R244])
    let loaded: LoadedPlan | undefined;
    let migrate = false;
    if (planSrc.bytes) {
      const fromFile = readPlanFile(planSrc.bytes, model);
      if (fromFile.status == 'ok') {
        loaded = fromFile;
      } else {
        console.log(`Plan file ${planName} ignored: ${fromFile.reason}`);
        messages.warning(`${planName}: CAM plan file is unreadable; ignored.`);
      }
    }
    if (!loaded) {
      const embedded = readEmbeddedPlan(bytes, model);
      if (embedded.status == 'ok') {
        loaded = embedded;
        migrate = true;  // written to the plan file at the next save ([R244])
      } else if (embedded.status == 'invalid') {
        console.log(`CAM block of ${fileName} ignored: ${embedded.reason}`);
        messages.warning(`${fileName}: CAM plan in the file is unreadable; ignored.`);
      }
    }
    let restored: { plan: MachiningPlan, activeSetupName?: string } | undefined;
    let loadMatches: ModelToolMatch[] = [];
    if (loaded) {
      const imported = await this.importModelPlan(token, loaded);
      if (token != this.loadToken) {
        return;
      }
      restored = {plan: imported.plan, activeSetupName: loaded.activeSetupName};
      loadMatches = imported.matches;
    }
    const rematch = restored ? loaded?.rematch : undefined;
    this.closePlanFile();
    this.loading = false;
    this.verifying = false;
    ++this.verifyToken;
    // every result computed for the previous model goes ([R247])
    this.simCache.clear();
    this.setupChecks.clear();
    this.opCycleTimes.clear();
    this.opKeyMemo.clear();
    this.startSolids.clear();
    this.startSolidShown = undefined;
    ++this.cycleTimeToken;
    this.exitOpSimulation(true);
    this.model = model;
    this.baseModel = base;
    this.edits = edits;
    this.failedEdits = failedEdits;
    this.stepBytes = geometry;
    this.fileSource = {fileName, source, sourcePath, bytes, rev: opts.rev,
      sdOrigin: source == 'sd' ? (opts.fromRestore ? opts.sdOrigin : serverUrl()) : undefined,
      protectPlan: (!!loaded && !restored) || (!!planSrc.bytes && (!loaded || migrate)),
    };
    // the STEP file is written only for its edit block, by the plan file's rules ([R252])
    this.stepSaver = new PlanFileSaver(stepEditsFileIo, stepFileTargetFor(source, sourcePath, opts.rev), fileName, {
      known: opts.fromRestore ? opts.stepKnown : contentHash(bytes),
      pending: !!opts.stepPending,
      build: () => bytes,
      what: 'model edits',
      conflictPath: conflictedStepPath,
    });
    this.fileTarget = planFileTargetFor(source, planSrc.path, planSrc.rev);
    const initial = planSrc.bytes && loaded && !migrate ? planSrc.bytes : undefined;
    this.planBytes = initial ? () => initial : undefined;
    this.planFile = new PlanFileSaver(stepPlanFileIo, this.fileTarget, planName, {
      ...(planSrc.known != undefined ? {known: planSrc.known} : {}),
      pending: !!opts.pendingSave && !!initial,
      ...(initial ? {build: () => initial} : {}),
    });
    this.selectedFaces = [];
    this.selectedEdges = [];
    this.partVisible = model.parts.map(() => true);
    this.previousInteractionId = undefined;  // start fresh model context for the agent
    this.cancelPendingCards();
    if (restored) {
      this.activeSetupName = restored.activeSetupName ?? restored.plan.setups[0]?.name ?? 'Setup 1';
      this.setPlan(restored.plan, false);
    } else {
      this.setPlan(emptyPlan(model), false);  // guess Setup 1 from the loaded part's shape ([R106], [R109])
    }
    this.hideAlert();

    const viewer = this.ensureViewer();
    if (viewer) {
      viewer.setShowEdges(this.showEdges);
      viewer.setShowAxes(this.showAxes);
      viewer.setModel(model);
      this.syncSetupOverlay();
    } else if (this.viewerError) {
      this.showAlert(this.viewerError);
    }
    this.renderState();
    if (rematch) {
      // the model changed: lost references are listed, never dropped silently ([R246], [R247])
      for (const item of rematch.review) messages.warning(reviewMessage(item));
      const summary = rematchSummary(rematch.remapped, rematch.review.length);
      if (rematch.review.length) messages.warning(summary);
      else messages.info(summary);
    }
    if ((restored && migrate) || rematch) {
      this.persistPlan();  // a legacy plan ([R244]) or re-matched references ([R247])
    } else if (!opts.fromRestore) {
      void this.saveSessionNow();
    }
    if (loadMatches.some(m => m.status == 'partial' || m.status == 'missing')) {
      this.openToolMatchDialog(fileName);
    }
  }

  // ---- The plan file next to the STEP file ([R240]-[R247])

  /**
   * Matches the loaded plan's model-local tools geometrically against the global tool table
   * ([R139]). Never modifies, overwrites, or clears the global tool table on load.
   */
  private async importModelPlan(
      token: number,
      loaded: { plan: MachiningPlan, tools: ModelTool[] },
  ): Promise<{ plan: MachiningPlan, matches: ModelToolMatch[] }> {
    if (loaded.plan.operations.length == 0) {
      return {plan: loaded.plan, matches: []};
    }
    if (!isOffline() && toolTableReported && !machineLocked()) {
      this.loadingEl.textContent = 'Checking tools\u2026';
      await Promise.race([
        refreshTools().then(() => true, () => false),
        new Promise<boolean>(resolve => setTimeout(() => resolve(false), TOOL_TABLE_READ_TIMEOUT_MS)),
      ]);
      if (token != this.loadToken) return {plan: loaded.plan, matches: []};
    }
    const bound = bindPlanToToolTable(loaded.plan, stepToolTable, loaded.tools);
    return {plan: bound.plan, matches: bound.matches};
  }

  /**
   * Re-matches the loaded plan's immutable model cutting geometry whenever the global tool table
   * changes ([R268]), without modifying or rewriting the saved `.touchnc` plan file.
   */
  private rebindPlanTools() {
    if (!this.model || this.plan.operations.length == 0) return;
    const {plan: bound} = bindPlanToToolTable(this.plan, stepToolTable);
    if (!toolBindingsChanged(this.plan, bound)) return;
    this.plan = bound;
    this.verifyMemo.clear();
    this.opKeyMemo.clear();
    for (const setup of [...this.setupChecks.keys()]) {
      if (this.setupChecks.get(setup)!.key != this.currentVerifyKey(setup)) this.setupChecks.delete(setup);
    }
    this.renderPlan();
    this.estimateMissingCycleTimes();
  }

  /** Opens the Tool matching dialog ([M62], [R139], [R268]) for partial matches and missing tools. */
  private openToolMatchDialog(contextName: string) {
    const bodyEl = panel('', toolMatchBodyClass);
    const inches = isInchMode();
    let busy = false;
    let shell: DialogShell | undefined;

    const rebuild = () => {
      const {matches} = bindPlanToToolTable(this.plan, stepToolTable);
      const partials = matches.filter((m): m is Extract<ModelToolMatch, { status: 'partial' }> => m.status == 'partial');
      const missing = matches.filter((m): m is Extract<ModelToolMatch, { status: 'missing' }> => m.status == 'missing');
      const items: HTMLElement[] = [];

      if (partials.length == 0 && missing.length == 0) {
        items.push(dialogMessage(`All tools for ${contextName} match the global tool table.`));
        bodyEl.replaceChildren(...items);
        return;
      }

      if (partials.length > 0) {
        items.push(panel('', verifyDialogSubheadClass, 'Partial geometry matches'));
        for (const m of partials) {
          const text = `Model T${m.tool.number} (${m.tool.name}) \u2192 T${m.slot} (${m.tableName}): ${describeToolDiffs(m.diffs, inches)}`;
          items.push(panel('', toolMatchWarnRowClass, text));
        }
      }

      if (missing.length > 0) {
        items.push(panel('', verifyDialogSubheadClass, 'Missing from tool table'));
        const locked = machineLocked();
        for (const m of missing) {
          const text = `Model T${m.tool.number} (${m.tool.name} \u2014 ${describeToolGeometry(m.tool)}): no matching tool in the tool table`;
          const actions = panel('', toolMatchActionsClass);
          if (m.closest) {
            const closest = m.closest;
            const replaceBtn = button(
                `cam-tool-replace-${m.tool.number}`,
                `Replace with T${closest.slot} (${closest.tableName})`,
                locked
                    ? 'Locked while running'
                    : `Replace Model T${m.tool.number} in this plan with closest tool T${closest.slot} (${closest.tableName} \u2014 ${describeToolGeometry(closest.tableParams)})`,
                () => {
                  if (busy || machineLocked()) return;
                  const replaced = replaceModelToolWithTableSlot(
                      this.plan, m.tool.number, closest.tableName, closest.tableParams,
                  );
                  const {plan: bound} = bindPlanToToolTable(replaced, stepToolTable);
                  this.plan = bound;
                  this.verifyMemo.clear();
                  this.opKeyMemo.clear();
                  for (const setup of [...this.setupChecks.keys()]) {
                    if (this.setupChecks.get(setup)!.key != this.currentVerifyKey(setup)) {
                      this.setupChecks.delete(setup);
                    }
                  }
                  this.renderPlan();
                  this.estimateMissingCycleTimes();
                  this.persistPlan();
                  messages.info(`Replaced Model T${m.tool.number} (${m.tool.name}) with T${closest.slot} (${closest.tableName}).`);
                  rebuild();
                },
                '',
                toolMatchReplaceBtnClass,
            );
            replaceBtn.disabled = busy || locked;
            actions.appendChild(replaceBtn);
          }
          if (m.freeSlot != undefined) {
            const slot = m.freeSlot;
            const createBtn = button(
                `cam-tool-create-${m.tool.number}`,
                `Create in T${slot}`,
                locked ? 'Locked while running' : `Add ${m.tool.name} to global T${slot} (unmeasured)`,
                async () => {
                  if (busy || machineLocked()) return;
                  busy = true;
                  createBtn.disabled = true;
                  try {
                    await addTool(slot, m.tool.name, pickModelToolParams(m.tool));
                    messages.info(`Added T${slot} (${m.tool.name}) to the tool table; set holder and measure Z on Tools.`);
                    this.rebindPlanTools();
                  } catch (e) {
                    messages.error(`Could not add T${slot}: ${e instanceof Error ? e.message : e}`);
                  } finally {
                    busy = false;
                    rebuild();
                  }
                },
                '',
                toolMatchCreateBtnClass,
            );
            createBtn.disabled = busy || locked;
            actions.appendChild(createBtn);
          } else {
            actions.appendChild(panel('', toolMatchFullBadgeClass, 'Tool table full'));
          }
          items.push(panel('', toolMatchMissingRowClass, [
            panel('', toolMatchRowTextClass, text),
            actions,
          ]));
        }
      }

      bodyEl.replaceChildren(...items);
    };

    rebuild();
    shell = new DialogShell({
      title: 'Tool matching',
      badge: 'warning',
      body: bodyEl,
      actions: [
        dialogButton('cam-tool-match-tools', 'Tools', () => {
          shell?.close();
          selectTab(TAB_TOOLS);
        }),
        dialogButton('cam-tool-match-close', 'Continue', () => shell?.close(), 'primary'),
      ],
      contentId: 'cam-tool-match-dialog',
    });
  }

  /**
   * Saves the current plan to the plan file (through the saver's timing rules) and refreshes the
   * last-session copy with the latest plan ([R120], [R240]).
   */
  private persistPlan() {
    if (!this.model || !this.fileSource) return;
    const build = this.planBytesBuilder();
    this.planBytes = build;
    this.planFile?.changed(build);
    void this.saveSessionNow();
  }

  /** Builds (lazily, once) the plan file's bytes for the current plan ([R240]). */
  private planBytesBuilder(): () => Uint8Array {
    const doc = buildPlanFileDocument(this.plan, this.activeSetupName, this.model!.fileName,
        modelToolsFor(this.plan), this.model!);
    let memo: Uint8Array | undefined;
    return () => (memo ??= encodePlanFile(doc));
  }

  /** The last-session copy with the latest plan, its real target and pending state ([R120], [R143]). */
  private saveSessionNow(): Promise<boolean> {
    const src = this.fileSource;
    if (!src) return Promise.resolve(false);
    const t = this.planFile?.target ?? this.fileTarget;
    const st = this.stepSaver?.target;
    const stepKnown = this.stepSaver?.knownContent;
    // the STEP file's latest Dropbox rev after an edit block upload ([R177], [R252])
    const rev = st?.kind == 'dropbox' && st.rev ? st.rev : src.rev;
    const planBytes = this.planBytes?.();
    const known = this.planFile?.knownContent;
    const write = saveLastCamSession({
      fileName: src.fileName,
      source: src.source,
      ...(src.sdOrigin ? {sdOrigin: src.sdOrigin} : {}),
      ...(src.sourcePath ? {sourcePath: src.sourcePath} : {}),
      ...(src.source == 'dropbox' && rev ? {rev} : {}),
      pendingSave: (t.kind == 'sd' || t.kind == 'dropbox') && !!this.planFile?.pending,
      ...(stepKnown != undefined ? {stepKnown} : {}),
      ...(this.stepSaver?.pending ? {stepPending: true} : {}),
      bytes: src.bytes,
      ...(planBytes ? {planText: utf8Decode(planBytes)} : {}),
      ...(t.kind != 'none' ? {planPath: t.path} : {}),
      ...(t.kind == 'dropbox' && t.rev ? {planRev: t.rev} : {}),
      ...(known != undefined && !src.protectPlan ? {planKnown: known} : {}),
    });
    this.sessionWrites.add(write);
    return write.finally(() => this.sessionWrites.delete(write));
  }

  // ---- Paired STEP and plan transfers ([R267])

  private sdWritable() {
    return !isOffline() && CONTROLLER_WRITABLE_STATES.includes(currentState.name);
  }

  private syncFileMenus() {
    const offline = isOffline();
    const sdReady = this.sdWritable();
    if (this.moving && (machineLocked() || (this.moveUsesSd && !sdReady))) this.moveInterrupted = true;
    this.openSdBtn.disabled = offline;
    this.openSdBtn.title = offline ? NOT_CONNECTED : OPEN_SD_TITLE;
    this.moveSdBtn.disabled = !sdReady;
    this.moveSdBtn.title = offline ? NOT_CONNECTED : sdReady ? 'Move to the SD card' : 'SD card is busy';
    const local = getStepFileBridge();
    this.moveLocalBtn.disabled = !local?.createLocalJob || !local.writePlan || !local.writeStep;
    this.moveLocalBtn.title = !this.moveLocalBtn.disabled ? 'Choose a local folder' : 'Moving to a local folder requires Electron';
    this.openMenu.trigger.disabled = this.moving;
    this.moveMenu.trigger.disabled = this.moving || this.loading || !this.model || machineLocked()
        || (this.fileSource?.source == 'sd' && !sdReady);
    if (machineLocked() || this.moveMenu.trigger.disabled) this.moveMenu.close();
    if (machineLocked()) this.openMenu.close();
  }

  private beginMove(destination: StepSource) {
    if (this.moving || this.loading || !this.model || !this.fileSource || !this.stepSaver || !this.planFile
        || machineLocked() || ((destination == 'sd' || this.fileSource.source == 'sd') && !this.sdWritable())) return;
    if (this.editsBusy || this.chatInFlight || this.generating || this.verifying) {
      messages.warning('Wait for the current CAM operation to finish before moving.');
      return;
    }
    this.abortDictation();
    this.moving = true;
    this.moveInterrupted = this.moveUsesSd = false;
    this.setup.inert = this.previewElement.inert = this.fileBar.inert = true;
    this.moveMenu.trigger.textContent = 'Moving…';
    this.syncFileMenus();
    this.moveTask = this.moveJob(destination, this.stepSaver, this.planFile).finally(() => {
      this.moving = false;
      this.setup.inert = this.previewElement.inert = this.fileBar.inert = false;
      this.moveMenu.trigger.textContent = 'Move';
      this.syncFileMenus();
      this.moveTask = undefined;
    });
  }

  private async moveJob(destination: StepSource, step: PlanFileSaver, plan: PlanFileSaver) {
    const src = this.fileSource!;
    const originalPlan = this.planBytes;
    const bridge = getStepFileBridge();
    const usesSd = src.source == 'sd' || destination == 'sd';
    this.moveUsesSd = usesSd;
    const controller = usesSd ? serverUrl() : '';
    const allowed = () => !this.moveInterrupted && !machineLocked()
        && (!usesSd || (this.sdWritable() && controller == serverUrl()));
    let switched = false;
    let label = '';
    try {
      // Drain active writes, not the pending edits: these belong at the new destination.
      await Promise.all([step.pauseForMove(), plan.pauseForMove(), ...this.sessionWrites]);
      const bytes = this.planBytesBuilder()();
      const target = await createJob(destination, bridge, src.fileName, src.bytes, bytes, allowed);
      if (!target) return;
      if (!allowed() || this.fileSource !== src || this.planFile !== plan || this.planBytes !== originalPlan) {
        throw new Error('Move interrupted; check the destination.');
      }
      const {stepPath, planPath, rev, planRev} = target;
      const nextStep = stepFileTargetFor(destination, stepPath, rev);
      const nextPlan = planFileTargetFor(destination, planPath, planRev);
      if (nextStep.kind == 'none' || nextPlan.kind == 'none' || planFilePath(stepPath) != planPath) {
        throw new Error('Destination does not support saving this job.');
      }
      label = `${destination == 'sd' ? 'SD Card' : destination == 'local' ? 'Local' : 'Dropbox'}: ${stepPath}`;
      // Rebind in place, without re-importing tools, regenerating setups or changing the view.
      this.fileSource = {fileName: src.fileName, source: destination, sourcePath: stepPath, rev,
        bytes: src.bytes, sdOrigin: destination == 'sd' ? controller : undefined};
      this.fileTarget = nextPlan;
      this.stepSaver = new PlanFileSaver(stepEditsFileIo, nextStep, src.fileName, {
        known: contentHash(src.bytes), what: 'model edits', conflictPath: conflictedStepPath,
      });
      this.planBytes = () => bytes;
      this.planFile = new PlanFileSaver(stepPlanFileIo, nextPlan, planFileName(src.fileName), {known: contentHash(bytes)});
      for (const model of [this.model, this.baseModel]) {
        if (model) { model.source = destination; model.sourcePath = stepPath; }
      }
      switched = true;
      this.renderState();
      if (!await this.saveSessionNow()) throw new Error('Could not save the new session. Original files kept.');
      if (src.protectPlan) throw new Error('The original plan was not loaded. Original files kept.');
      if (src.source == 'sd' && src.sdOrigin !== controller) throw new Error('Cannot verify the original SD controller.');
      await removeOriginalJob(src.source, src.sourcePath, step, plan, bridge, allowed);
      messages.info(`Moved to ${label}`);
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      if (switched) messages.warning(`Now using ${label}. Original cleanup incomplete: ${reason}`);
      else messages.error(`Move failed: ${reason} Original files kept.`);
    } finally {
      step.finishMove(switched);
      plan.finishMove(switched);
    }
  }

  /** The file is closed (Clear, another file): its pending save is written now or when allowed ([R141]). */
  private closePlanFile() {
    for (const saver of [this.planFile, this.stepSaver]) {
      if (saver) void saver.flush('close').finally(() => saver.dispose());
    }
    this.planFile = undefined;
    this.stepSaver = undefined;
  }

  /** Electron is closing the window ([R143]): save the plan and the session copy first. */
  private async flushBeforeQuit(): Promise<void> {
    await this.moveTask;
    try {
      await Promise.all([this.planFile?.flush('quit'), this.stepSaver?.flush('quit')]);
    } finally {
      await this.saveSessionNow();
    }
  }

  /**
   * Downloads the current plan as `<stem>.touchnc` ([R144]) and, with model edits, the STEP file with
   * its edit block ([R255]).
   */
  private downloadWithPlan() {
    if (!this.model) return;
    const save = (bytes: Uint8Array, name: string, type: string) => {
      const url = URL.createObjectURL(new Blob([bytes as BlobPart], {type}));
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    };
    save(this.planBytesBuilder()(), planFileName(this.model.fileName), 'application/json');
    if (this.edits.length && this.fileSource) save(this.fileSource.bytes, this.fileSource.fileName, 'application/step');
  }

  // ---- Model edits ([R250]-[R257])

  /**
   * The base model with `edits` applied by the edit engine ([R251]), and the edits it could not apply
   * ([R253]): every face and edge keeps its ID, else the edits count as failed.
   */
  private async computeEdited(geometry: Uint8Array, base: StepModel, edits: ModelEdit[],
                              onStatus?: (status: string) => void): Promise<{ model: StepModel, failed: FailedEdit[] }> {
    const {engine, used, failed} = engineEdits(base, edits);
    const order = (list: FailedEdit[]) => list.sort((a, b) =>
        edits.findIndex(e => e.faceId == a.faceId) - edits.findIndex(e => e.faceId == b.faceId));
    if (!engine.length) return {model: base, failed};
    const all = (reason: string) => ({model: base, failed: order([...failed, ...used.map(u => ({faceId: u.faceId, reason}))])});
    let r: EngineResult;
    try {
      r = await applyModelEdits(geometry, engine, meshLayout(base), onStatus);
    } catch (e) {
      return all(e instanceof Error ? e.message : String(e));
    }
    const engineFailed = r.failures.map(f => ({faceId: used[f.index].faceId, reason: f.reason}));
    if (engineFailed.length == used.length) return {model: base, failed: order([...failed, ...engineFailed])};
    try {
      const model = alignEdgeIds(base, buildStepModel(r.result, base.fileName, base.source, base.sourcePath));
      return {model, failed: order([...failed, ...engineFailed])};
    } catch (e) {
      return all(e instanceof Error ? e.message : String(e));
    }
  }

  /** The model edit list and which of its edits are applied ([R254], [R256]). */
  modelEdits(): { edits: ModelEdit[], failed: FailedEdit[] } {
    return {edits: [...this.edits], failed: [...this.failedEdits]};
  }

  /**
   * Sets (or with `clear` removes) one face's model edit ([R250], [R255], [R256]): validated, applied
   * to the original geometry with the other edits, then the model is replaced in place and the STEP
   * file's edit block saved. A new value the engine cannot apply is refused ([M50]).
   */
  async setModelEdit(req: EditRequest | { faceId: number, clear: true }): Promise<{ edits: ModelEdit[] } | { error: string }> {
    const fail = (reason: string) => {
      const text = `Cannot edit face #${req.faceId}: ${reason}`;
      messages.error(text);
      return {error: text};
    };
    if (!this.baseModel || !this.fileSource || !this.stepBytes || this.loading) return {error: 'No STEP model is loaded.'};
    if (machineLocked()) return fail('a program is running');
    if (this.editsBusy) return fail('model edits are being applied');
    const clear = 'clear' in req;
    const next = clear ? {edits: withoutEdit(this.baseModel, this.edits, req.faceId)} : withEdit(this.baseModel, this.edits, req);
    if ('error' in next) return fail(next.error.replace(/\.$/, ''));
    const token = this.loadToken;
    const base = this.baseModel;
    this.editsBusy = true;
    this.renderFaceInfo();
    this.loadingEl.textContent = 'Applying model edits\u2026';
    try {
      const applied = await this.computeEdited(this.stepBytes, base, next.edits);
      if (token != this.loadToken || base != this.baseModel) return {error: 'The model was closed.'};
      // a new value must apply, and must not stop another edit from applying
      const newlyFailed = applied.failed.filter(f => !this.failedEdits.some(o => o.faceId == f.faceId));
      if (!clear && newlyFailed.length) return fail(newlyFailed[0].reason);
      this.commitEdits(next.edits, applied);
      return {edits: [...next.edits]};
    } finally {
      this.editsBusy = false;
      this.renderState();
    }
  }

  /** Stores a new edit list: the STEP bytes, the model in place, the plan and the saves ([R255]). */
  private commitEdits(edits: ModelEdit[], applied: { model: StepModel, failed: FailedEdit[] }) {
    if (!this.fileSource) return;
    this.edits = edits;
    this.failedEdits = applied.failed;
    const bytes = writeModelEdits(this.fileSource.bytes, edits);
    this.fileSource = {...this.fileSource, bytes};
    this.replaceModel(applied.model);
    this.stepSaver?.changed(() => bytes);
    this.persistPlan();  // the plan file gets the edited model's hash and fingerprints ([R240])
  }

  /** Shows an edited model in place of the current one: same IDs, every computed result dropped ([R255], [R247]). */
  private replaceModel(model: StepModel) {
    this.verifying = false;
    ++this.verifyToken;
    this.simCache.clear();
    this.setupChecks.clear();
    this.opCycleTimes.clear();
    this.opKeyMemo.clear();
    this.verifyMemo.clear();
    this.startSolids.clear();
    this.startSolidShown = undefined;
    ++this.cycleTimeToken;
    this.exitOpSimulation(true);
    const faceIds = this.selectedFaces.map(f => f.id);
    const edgeIds = this.selectedEdges.map(e => e.id);
    this.model = model;
    this.selectedFaces = faceIds.map(id => model.faces[id - 1]).filter(f => !!f);
    this.selectedEdges = edgeIds.map(id => model.edges[id - 1]).filter(e => !!e);
    const viewer = this.viewer;
    if (viewer) {
      viewer.setModel(model, {keepView: true});
      this.partVisible.forEach((vis, i) => {
        if (!vis) viewer.setPartVisible(i, false);
      });
      viewer.selectFaces(this.selectedFaces.map(f => f.id));
      viewer.selectEdges(this.selectedEdges.map(e => e.id));
      this.syncSetupOverlay();
    }
    this.renderState();
    this.estimateMissingCycleTimes();
  }

  /** Opens the numpad for a face's model edit: its offset or diameter in active units ([R250]). */
  private openEditNumpad(faceId: number) {
    if (!this.baseModel) return;
    const target = editTarget(this.baseModel, faceId);
    if ('error' in target) return;
    const canonicalId = target.face.id;
    const inches = isInchMode();
    const toUnits = (mm: number) => Number((inches ? mm / 25.4 : mm).toFixed(inches ? 4 : 3));
    const current = this.edits.find(e => target.faceIds.includes(e.faceId));
    const value = target.kind == 'move'
        ? (current?.kind == 'move' ? current.offsetMm : 0)
        : (current?.kind == 'diameter' ? current.diameterMm : target.diameterMm);
    new Numpad(NumpadType.FLOAT, () => String(toUnits(value)), s => {
      const v = Number(s);
      if (!isFinite(v)) return;
      const mm = inches ? v * 25.4 : v;
      void this.setModelEdit(target.kind == 'move' ? {faceId: canonicalId, offsetMm: mm} : {faceId: canonicalId, diameterMm: mm});
    });
  }

  /** The `Edits` list of the model card ([R254]). */
  private renderEditRows(): HTMLElement[] {
    if (!this.edits.length) return [];
    const inches = isInchMode();
    const unit = inches ? 'in' : 'mm';
    const rows = this.edits.map(e => {
      const failed = this.failedEdits.find(f => f.faceId == e.faceId);
      const ids = editFaceIds(this.baseModel, e.faceId);
      const faceLabel = formatEditFaces(ids);
      const text = `${faceLabel} \u00b7 ${describeEdit(e, mm => formatStepLength(mm, inches), unit)}${failed ? ' \u00b7 not applied' : ''}`;
      const label = button(`step-edit-${e.faceId}`, text, failed ? failed.reason : `Select ${faceLabel.toLowerCase()}`,
          () => this.applyFaceSelection(ids, 'replace', true), '', editRowLabelClass);
      const remove = button(`step-edit-remove-${e.faceId}`, '\u00d7', `Remove the edit of ${faceLabel.toLowerCase()}`,
          () => void this.setModelEdit({faceId: e.faceId, clear: true}), '', miniBtnClass);
      remove.disabled = this.editsBusy || machineLocked();
      return panel('', editRowClass, [label, remove]);
    });
    return [panel('', measureSubheaderClass, 'Edits'), panel('step-edits', undefined, rows)];
  }

  private startLoading(status: string) {
    this.loading = true;
    this.hideAlert();
    this.loadingEl.textContent = status;
    this.renderState();
  }

  private handleLoadFailure(token: number, label: string, err: unknown) {
    if (token != this.loadToken) {
      return;
    }
    this.loading = false;
    const detail = err instanceof Error ? err.message : String(err);
    this.reportError(`${label}: ${detail}`);
    this.renderState();
  }

  private reportError(text: string) {
    this.showAlert(text);
    messages.error(`STEP viewer: ${text}`);
  }

  private showAlert(text: string) {
    this.alertEl.textContent = text;
    this.alertEl.style.display = '';
  }

  private hideAlert() {
    this.alertEl.textContent = '';
    this.alertEl.style.display = 'none';
  }

  private ensureViewer(): StepViewer3D | undefined {
    if (!this.viewer && this.holder.isConnected) {
      try {
        this.viewer = new StepViewer3D(this.holder, (sel: SelectionSnapshot) => {
          this.selectedFaces = sel.faces;
          this.selectedEdges = sel.edges;
          this.renderSelectionViews();
        });
        this.viewer.onHoverChanged = edge => this.renderHover(edge);
        this.viewer.setShowEdges(this.showEdges);
        this.viewer.setShowAxes(this.showAxes);
        this.viewerError = undefined;
      } catch (e) {
        this.viewerError = `3D preview unavailable: ${e}`;
      }
    }
    return this.viewer;
  }

  private setShowEdges(show: boolean) {
    this.showEdges = show;
    setToggled(this.edgesToolbarBtn, show);
    setToggled(this.edgesBtn, show);
    this.viewer?.setShowEdges(show);
  }

  private setShowAxes(show: boolean) {
    this.showAxes = show;
    setToggled(this.axesBtn, show);
    this.viewer?.setShowAxes(show);
  }

  private wireDragAndDrop() {
    this.previewElement.addEventListener('dragover', ev => {
      ev.preventDefault();
      this.previewElement.classList.add(dragOverClass.name);
    });
    this.previewElement.addEventListener('dragleave', () => {
      this.previewElement.classList.remove(dragOverClass.name);
    });
    this.previewElement.addEventListener('drop', ev => {
      ev.preventDefault();
      this.previewElement.classList.remove(dragOverClass.name);
      this.loadLocalFiles([...(ev.dataTransfer?.files ?? [])]);
    });
  }

  // ---- Selection coordination (shared by mouse taps, Inspect UI, and AI agent tools)

  private applyFaceSelection(ids: number[], mode: 'replace' | 'add' | 'remove', focus: boolean): number[] {
    if (this.simActive) {
      this.exitOpSimulation(true);
    }
    if (!this.model) {
      this.selectedFaces = [];
      this.viewer?.selectFaces([]);
      this.renderSelectionViews();
      return [];
    }
    const current = this.selectedFaces.map(f => f.id);
    let nextIds: number[];
    if (mode == 'add') {
      nextIds = [...new Set([...current, ...ids])];
    } else if (mode == 'remove') {
      const rm = new Set(ids);
      nextIds = current.filter(id => !rm.has(id));
    } else {
      nextIds = [...new Set(ids)];
    }
    const validIds = nextIds.filter(id => id >= 1 && id <= this.model!.faces.length);
    this.selectedFaces = validIds.map(id => this.model!.faces[id - 1]);
    this.viewer?.selectFaces(validIds);
    if (focus && validIds.length > 0) {
      this.viewer?.focusSelection();
    }
    this.renderSelectionViews();
    return validIds;
  }

  private applyEdgeSelection(ids: number[], mode: 'replace' | 'add' | 'remove', focus: boolean): number[] {
    if (this.simActive) {
      this.exitOpSimulation(true);
    }
    if (!this.model) {
      this.selectedEdges = [];
      this.viewer?.selectEdges([]);
      this.renderSelectionViews();
      return [];
    }
    const current = this.selectedEdges.map(e => e.id);
    let nextIds: number[];
    if (mode == 'add') {
      nextIds = [...new Set([...current, ...ids])];
    } else if (mode == 'remove') {
      const rm = new Set(ids);
      nextIds = current.filter(id => !rm.has(id));
    } else {
      nextIds = [...new Set(ids)];
    }
    const validIds = nextIds.filter(id => id >= 1 && id <= this.model!.edges.length);
    this.selectedEdges = validIds.map(id => this.model!.edges[id - 1]);
    this.viewer?.selectEdges(validIds);
    if (focus && validIds.length > 0) {
      this.viewer?.focusSelection();
    }
    this.renderSelectionViews();
    return validIds;
  }

  private clearAllSelection() {
    this.selectedFaces = [];
    this.selectedEdges = [];
    this.viewer?.clearSelection();
    this.renderSelectionViews();
  }

  private buildAgentContext(): CamAgentContext {
    return {
      model: this.model,
      selectedFaceIds: this.selectedFaces.map(f => f.id),
      selectedEdgeIds: this.selectedEdges.map(e => e.id),
      partVisible: [...this.partVisible],
      showEdges: this.showEdges,
      showAxes: this.showAxes,
      selectFaces: (ids, mode, focus) => this.applyFaceSelection(ids, mode, focus),
      selectEdges: (ids, mode, focus) => this.applyEdgeSelection(ids, mode, focus),
      clearSelection: () => this.clearAllSelection(),
      setView: opts => {
        if (opts.showEdges != undefined) {
          this.setShowEdges(opts.showEdges);
        }
        if (opts.showAxes != undefined) {
          this.setShowAxes(opts.showAxes);
        }
        if (opts.partVisibility) {
          for (const pv of opts.partVisibility) {
            this.partVisible[pv.partIndex] = pv.visible;
            this.viewer?.setPartVisible(pv.partIndex, pv.visible);
          }
          this.renderParts();
        }
        if (opts.view == 'fit') {
          this.viewer?.fit();
        } else if (opts.view == 'selection') {
          this.viewer?.focusSelection();
        } else if (opts.view) {
          this.viewer?.setView(opts.view);
        }
      },
      captureViewport: view => this.viewer?.capturePngBase64(view),
      plan: this.plan,
      commitPlan: plan => this.setPlan(plan),
      ...(this.baseModel ? {
        modelEdits: this.modelEdits(),
        setModelEdit: req => this.setModelEdit(req),
      } : {}),
      activeSetupName: this.activeSetup().name,
      selectSetup: name => this.selectSetup(name),
      ...(this.model && this.stepBytes ? {
        simulateOperations: (ops, opts) => this.agentSimulateOperations(ops, opts),
        captureSimulation: (outcome, opts) => this.viewer?.captureSimulatedStockPng({
          evalSetup: outcome.evalSetup,
          stockMesh: outcome.stockMesh,
          gcodeModel: outcome.gcodeModel,
          showPaths: opts.showToolpath,
        }, opts.view),
      } : {}),
    };
  }

  /**
   * Agent `simulate_operations` backend ([R123]): generates + simulates one setup's supported ops
   * through the same per-selection cache as the op-card stock preview ([R119]), so tapping those
   * cards afterwards shows the stock instantly. Never touches the live viewport or the machine.
   */
  private async agentSimulateOperations(
      ops: PlanOperation[],
      opts: { gougeCheck: boolean, deviationCheck?: boolean, signal?: AbortSignal },
  ): Promise<OpSimOutcome> {
    const model = this.model;
    const bytes = this.stepBytes;
    const plan = this.plan;
    if (!model || !bytes) {
      return {ok: false, error: 'No STEP model is loaded.'};
    }
    const key = this.opsSimCacheKey(ops);
    const cached = key ? this.simCacheGet(key) : undefined;
    const setup = ops[0]?.setup;
    if (cached && (!opts.gougeCheck || cached.outcome.gouge?.checked)
        && (!opts.deviationCheck || (cached.outcome.deviations && cached.verifyKey != undefined && cached.verifyKey == this.currentVerifyKey(setup)))) {
      return cached.outcome;
    }
    const verifyKey = opts.deviationCheck ? setupVerifyKey(plan, model, setup) : undefined;
    const outcome = await simulatePlanOperations(plan, ops, model, bytes, {
      gougeCheck: opts.gougeCheck, deviationCheck: opts.deviationCheck, signal: opts.signal,
    });
    if (outcome.ok && !opts.signal?.aborted && this.model === model) {
      if (key) this.simCacheSet(key, outcome, verifyKey);
      const addedTime = this.recordOpCycleTimes(plan, model, outcome.setupOpResults ?? outcome.opResults);
      this.recordChecks(setup, verifyKey, outcome);
      if (addedTime && !verifyKey) this.renderPlan();
    }
    return outcome;
  }

  /** Stores a simulation's verification results for its setup and re-renders the op cards ([R126]). */
  private recordChecks(setup: string, key: string | undefined, outcome: Extract<OpSimOutcome, { ok: true }>) {
    if (!key || !outcome.setupOpResults || !outcome.deviations) return;
    this.setChecks(setup, {key, opResults: outcome.setupOpResults, gouge: outcome.gouge, leftover: outcome.leftover});
  }

  private setChecks(setup: string, checks: SetupCheckResults & { key: string }) {
    const current = this.currentVerifyKey(setup);
    if (checks.key != current && this.setupChecks.get(setup)?.key == current) return;  // keep the valid ones
    this.setupChecks.set(setup, checks);
    if (this.model) {
      this.recordOpCycleTimes(this.plan, this.model, checks.opResults);
    }
    const memo = this.verifyMemo.get(setup);
    if (memo) memo.deviations = undefined;
    this.renderPlan();
  }

  private opRequestKey(op: PlanOperation): string | undefined {
    if (!this.model) return undefined;
    if (!this.opKeyMemo.has(op.id)) {
      this.opKeyMemo.set(op.id, requestKey(this.plan, this.model, opContextOps(this.plan, op)));
    }
    return this.opKeyMemo.get(op.id);
  }

  private setOpCycleTime(key: string, cycleTime: string): boolean {
    const prev = this.opCycleTimes.get(key);
    this.opCycleTimes.delete(key);
    this.opCycleTimes.set(key, cycleTime);
    while (this.opCycleTimes.size > 64) {
      this.opCycleTimes.delete(this.opCycleTimes.keys().next().value!);
    }
    return prev != cycleTime;
  }

  private recordOpCycleTimes(plan: MachiningPlan, model: StepModel, results: CamGenerateOpResult[] | undefined): boolean {
    if (!results || results.length == 0) return false;
    let changed = false;
    for (const r of results) {
      if (r.id == null || !r.cycleTime) continue;
      const op = plan.operations.find(o => o.id == r.id);
      if (!op) continue;
      const key = requestKey(plan, model, opContextOps(plan, op));
      if (key && this.setOpCycleTime(key, r.cycleTime)) changed = true;
    }
    return changed;
  }

  private opCycleTimeDisplay(op: PlanOperation): string | undefined {
    const key = this.opRequestKey(op);
    return key ? formatCycleTimeDisplay(this.opCycleTimes.get(key)) : undefined;
  }

  /**
   * Computes missing per-operation estimated run times in the background using the fast native
   * TS/WASM engine sequentially per setup so rest-machined operations
   * reflect accurate cycle times right away ([R108], [R159]).
   */
  private estimateMissingCycleTimes() {
    const token = ++this.cycleTimeToken;
    const model = this.model;
    const bytes = this.stepBytes;
    const plan = this.plan;
    if (!model || !bytes) return;
    const setupsWithMissing: string[] = [];
    for (const op of plan.operations) {
      if (!SUPPORTED_GENERATE_TYPES.has(op.type)) continue;
      const key = this.opRequestKey(op);
      if (key && !this.opCycleTimes.has(key) && !setupsWithMissing.includes(op.setup)) {
        setupsWithMissing.push(op.setup);
      }
    }
    if (setupsWithMissing.length == 0) return;

    void (async () => {
      for (const setupName of setupsWithMissing) {
        if (token != this.cycleTimeToken || this.model !== model) return;
        const ops = setupOperations(plan, setupName);
        if (ops.length == 0) continue;
        const built = buildContourRequests({...plan, operations: ops}, model, new Uint8Array(0));
        if (!built.ok || built.requests.length != 1) continue;
        const req = built.requests[0];
        await new Promise<void>(r => setTimeout(r, 0));
        if (token != this.cycleTimeToken || this.model !== model) return;
        try {
          const res = await generateNativeRequest(req, model);
          if (token != this.cycleTimeToken || this.model !== model) return;
          if (this.recordOpCycleTimes(plan, model, res.operations)) {
            this.renderPlan();
          }
        } catch {
          // Best-effort estimate; ignore failures (surfaced when user runs Verify/Simulate/Generate).
        }
      }
    })();
  }

  /** The setup's verification key for the current plan (memoized until the plan changes). */
  private currentVerifyKey(setup: string): string | undefined {
    let memo = this.verifyMemo.get(setup);
    if (!memo) {
      memo = {key: this.model ? setupVerifyKey(this.plan, this.model, setup) : undefined};
      this.verifyMemo.set(setup, memo);
    }
    return memo.key;
  }

  /**
   * The setup's verdicts for the current plan: rebuilt from its stored results while its operations,
   * tools and stock are unchanged ([R127], [R133]); undefined otherwise.
   */
  private setupDeviations(setup: string): { ops: Map<number, OpDeviation>, plan: PlanDeviation } | undefined {
    const checks = this.setupChecks.get(setup);
    const key = this.currentVerifyKey(setup);
    if (!checks || key == undefined || checks.key != key) return undefined;
    const memo = this.verifyMemo.get(setup)!;
    if (!memo.deviations) {
      const devs = buildDeviations(setupOperations(this.plan, setup), checks.opResults, checks.gouge, checks.leftover, this.plan.operations);
      memo.deviations = {ops: new Map(devs.map(d => [d.opId, d])), plan: planDeviation(setup, checks.gouge, checks.leftover)};
    }
    return memo.deviations;
  }

  private opDeviation(op: PlanOperation): OpDeviation | undefined {
    return this.setupDeviations(op.setup)?.ops.get(op.id);
  }

  /** Whether the setup already has verification results for the current plan. */
  private hasSetupDeviations(setup: string): boolean {
    return this.setupDeviations(setup) != undefined;
  }

  /** Clickable verification status pill in an op card's header ([R127]). */
  private renderVerifyBadge(op: PlanOperation, num: number, d: OpDeviation | undefined): HTMLButtonElement {
    const verdict = d ? d.verdict : 'unverified';
    const label = d ? VERDICT_LABELS[d.verdict] : 'Unverified';
    const badge = document.createElement('button');
    badge.type = 'button';
    badge.textContent = label;
    badge.className = `${verifyBadgeClasses[verdict].name} camPlanVerify camVerifyBadge`;
    badge.dataset.verdict = verdict;
    badge.title = d
        ? ([d.reason, d.note].filter(Boolean).join(' \u00b7 ') || 'Click for verification details')
        : 'Not verified yet \u2014 click for details';
    badge.onclick = ev => {
      ev.stopPropagation();
      this.openVerifyDialog(op, num, d);
    };
    return badge;
  }

  /** Modal dialog with full verification details for one operation ([R127]). */
  private openVerifyDialog(op: PlanOperation, num: number, d: OpDeviation | undefined) {
    const inches = isInchMode();
    const unit = inches ? 'in' : 'mm';
    const len = (mm: number) => `${formatStepLength(mm, inches)} ${unit}`;
    const verdict = d ? d.verdict : 'unverified';
    const verdictLabel = d ? VERDICT_LABELS[d.verdict] : 'Unverified';

    const statusPill = panel('', verifyBadgeClasses[verdict], verdictLabel);
    statusPill.dataset.verdict = verdict;
    const bodyChildren: HTMLElement[] = [
      panel('', verifyDialogHeadClass, [
        statusPill,
        ...(d?.reason ? [panel('', verifyDialogReasonClass, d.reason)] : []),
      ]),
    ];

    if (d) {
      const rows: [string, string][] = [];
      if (d.gouge) rows.push(['Gouge', len(d.gouge.maxDepthMm)]);
      if (d.leftover?.checked && d.leftover.maxMm != undefined) {
        const robust = d.leftover.robustMaxMm ?? d.leftover.maxMm;
        rows.push(['Leftover max', len(robust)]);
        const w = d.leftover.worst;
        if (w) {
          rows.push([
            'Raw max',
            `${len(d.leftover.maxMm)}${w.faceId ? ` (Face #${w.faceId})` : ''} at X${formatStepLength(w.xMm, inches)} Y${formatStepLength(w.yMm, inches)} Z${formatStepLength(w.zMm, inches)}`,
          ]);
        }
        rows.push(['Tolerance', `${Math.round(d.leftover.inTolPercent ?? 0)}% (\u00b1${len(d.toleranceMm)})`]);
      }
      for (const l of d.leftover?.leftForLater ?? []) {
        const pos = this.plan.operations.findIndex(o => o.id == l.id);
        const rest = (l.residualMaxMm ?? 0) > d.toleranceMm ? `, ${len(l.residualMaxMm!)} still left` : '';
        rows.push([`Left for op ${pos >= 0 ? pos + 1 : l.id}`, `\u2192 ${len(l.robustMaxMm)} (${l.name})${rest}`]);
      }
      for (const inh of d.inherited ?? []) {
        const pos = this.plan.operations.findIndex(o => o.id == inh.opId);
        rows.push([`Left on op ${pos >= 0 ? pos + 1 : inh.opId}`, `${len(inh.residualMaxMm)} (${inh.opName})`]);
      }
      if (d.note) rows.push(['Note', d.note]);
      if (rows.length > 0) {
        bodyChildren.push(panel('', verifyDialogGridClass, rows.flatMap(([k, v]) => [
          panel('', planOpLabelClass, k),
          panel('', verifyDialogValueClass, v),
        ])));
      }
      if (d.gouge && d.gouge.volumeMm3 > 0 && d.gouge.locations.length > 0) {
        bodyChildren.push(panel('', verifyDialogSubheadClass, 'Gouge locations'));
        for (const l of d.gouge.locations.slice(0, 5)) {
          const kind = l.holder ? 'Holder collision' : 'Gouge';
          bodyChildren.push(panel('', verifyDialogLineClass,
              `${kind} ${len(l.depthMm ?? d.gouge.maxDepthMm)} at X${formatStepLength(l.xMm, inches)} Y${formatStepLength(l.yMm, inches)} Z${formatStepLength(l.zMinMm, inches)}${l.line ? ` (line ${l.line})` : ''}`));
        }
      }
      const badFaces = (d.leftover?.faces ?? []).filter(f => f.inTolPercent < 100).slice(0, 5);
      if (badFaces.length > 0) {
        bodyChildren.push(panel('', verifyDialogSubheadClass, 'Out-of-tolerance faces'));
        for (const f of badFaces) {
          bodyChildren.push(panel('', verifyDialogLineClass,
              `Face #${f.faceId} (${f.kind}): max ${len(f.robustMaxMm ?? f.maxMm)}, ${Math.round(f.inTolPercent)}% in tol${f.restPercent + f.undercutPercent >= 50 ? ' \u00b7 rest material' : ''}`));
        }
      }
    } else {
      bodyChildren.push(dialogMessage('This operation has not been verified yet. Tap Verify to run gouge and leftover checks for this setup.'));
    }

    const body = panel('cam-verify-dialog', verifyDialogBodyClass, bodyChildren);
    const actions: HTMLButtonElement[] = [];
    let shell!: DialogShell;
    if (!d && SUPPORTED_GENERATE_TYPES.has(op.type) && !this.verifying && !machineLocked()) {
      actions.push(dialogButton('cam-verify-dialog-run', 'Verify', () => {
        shell.close();
        void this.verifyPlan();
      }, 'primary'));
    }
    actions.push(dialogButton('cam-verify-dialog-close', 'Close', () => shell.close()));
    shell = new DialogShell({
      title: `${num} \u00b7 ${op.name}`,
      body,
      actions,
      contentCss: verifyDialogClass,
    });
  }

  // ---- AI Assistant voice dictation ([R264])

  private async toggleDictation(): Promise<void> {
    if (this.dictationState == 'connecting' || this.dictationState == 'listening') {
      await this.stopDictation(true);
    } else if (this.dictationState == 'idle') {
      await this.startDictation();
    }
  }

  private async startDictation(): Promise<void> {
    if (this.dictationState != 'idle' || this.chatInFlight || !preferences.geminiApiKey()) {
      return;
    }
    const token = ++this.dictationToken;
    this.micController = new AbortController();
    this.dictationPrefix = this.chatInput.value;
    this.dictationState = 'connecting';
    this.renderChatPanel();

    try {
      const session = await liveTranscribeStarter({
        signal: this.micController.signal,
        onLevel: level => {
          if (token == this.dictationToken) this.chatMicBtn.style.setProperty('--mic-level', `${level * 100}%`);
        },
        apiKey: preferences.geminiApiKey(),
        onReady: () => {
          if (token != this.dictationToken || this.dictationState != 'connecting') return;
          this.dictationState = 'listening';
          this.renderChatPanel();
        },
        onTranscript: update => {
          if (token != this.dictationToken) return;
          this.chatInput.value = joinDictationPrefix(this.dictationPrefix, update.combinedText);
          this.chatInput.scrollTop = this.chatInput.scrollHeight;
        },
        onEnd: () => {
          if (token != this.dictationToken) return;
          this.dictationSession = undefined;
          this.dictationState = 'idle';
          this.renderChatPanel();
        },
        onError: reason => this.dictationFailed(token, reason),
      });
      if (token != this.dictationToken) {
        session.abort();
        return;
      }
      this.dictationSession = session;
    } catch (err) {
      this.dictationFailed(token, err instanceof Error ? err.message : String(err));
    }
  }

  private dictationFailed(token: number, reason: string) {
    if (token != this.dictationToken) return;
    this.abortDictation();  // invalidates any Send waiting on the final transcript
    messages.error(`Dictation failed: ${reason}`);
  }

  private async stopDictation(focusInput: boolean): Promise<void> {
    if (this.dictationState == 'idle' || this.dictationState == 'stopping') {
      return;
    }
    const token = this.dictationToken;
    const session = this.dictationSession;
    this.dictationState = 'stopping';
    this.renderChatPanel();

    if (!session) {
      this.abortDictation();
      return;
    }

    const finalText = await session.stop();
    if (token != this.dictationToken) {
      return;
    }
    if (finalText) {
      this.chatInput.value = joinDictationPrefix(this.dictationPrefix, finalText);
      this.chatInput.scrollTop = this.chatInput.scrollHeight;
    }
    this.dictationSession = undefined;
    this.dictationState = 'idle';
    this.renderChatPanel();
    if (focusInput) {
      this.chatInput.focus();
    }
  }

  private abortDictation() {
    ++this.dictationToken;
    const session = this.dictationSession;
    this.dictationSession = undefined;
    const wasActive = this.dictationState != 'idle';
    this.dictationState = 'idle';
    session?.abort();
    this.micController?.abort();
    this.micController = undefined;
    if (wasActive) {
      this.renderChatPanel();
    }
  }

  // ---- AI Assistant chat execution

  private async submitInput(): Promise<void> {
    if (this.chatInFlight || this.dictationState == 'stopping') {
      return;
    }
    if (this.dictationState == 'connecting' || this.dictationState == 'listening') {
      const token = this.dictationToken;
      await this.stopDictation(false);
      if (token != this.dictationToken) return;
    }
    const q = this.chatInput.value.trim();
    if (!q || this.chatInFlight) {
      return;
    }
    this.chatInput.value = '';
    return this.submitQuestion(q);
  }

  private submitQuestion(question: string): Promise<void> {
    const trimmed = question.trim();
    if (!trimmed || this.chatInFlight) {
      return Promise.resolve();
    }
    const turn: ChatTurn = {
      question: trimmed,
      toolsUsed: [],
      cards: [],
      pending: true,
    };
    this.replyExpanded = false;
    this.chatTurns.push(turn);
    return this.executeTurn(turn);
  }

  private retryTurn(turn: ChatTurn): Promise<void> {
    if (this.chatInFlight) {
      return Promise.resolve();
    }
    this.replyExpanded = false;
    turn.error = undefined;
    turn.answer = undefined;
    turn.toolsUsed = [];
    turn.cards = [];
    turn.pending = true;
    return this.executeTurn(turn);
  }

  private async executeTurn(turn: ChatTurn): Promise<void> {
    this.chatInFlight = true;
    this.chatAbort = new AbortController();
    const signal = this.chatAbort.signal;
    this.renderChatPanel();

    try {
      const res = await runCamAgentTurn({
        question: turn.question,
        previousInteractionId: this.previousInteractionId,
        apiKey: preferences.geminiApiKey(),
        model: preferences.geminiModel(),
        thinkingLevel: preferences.geminiThinkingLevel(),
        getContext: () => this.buildAgentContext(),
        onToolUsed: badge => {
          turn.toolsUsed.push(badge);
          this.renderChatPanel();
        },
        // offline the cached table is used read-only ([R223])
        refreshToolTable: () => isOffline() ? Promise.resolve() : refreshTools(),
        onRequestConfirmation: action => isOffline()
            ? Promise.resolve<CamWriteResult>({status: 'error', error: OFFLINE_TOOL_TABLE})
            : new Promise<CamWriteResult>(resolve => {
              turn.cards.push({action, status: 'pending', resolve});
              this.renderChatPanel();
            }),
        signal,
      });
      this.previousInteractionId = res.interactionId || this.previousInteractionId;
      turn.answer = res.answer;
    } catch (err) {
      if (err instanceof Error && err.name == 'AbortError') {
        turn.error = 'Cancelled.';
      } else {
        turn.error = err instanceof Error ? err.message : String(err);
      }
    } finally {
      turn.pending = false;
      this.chatInFlight = false;
      this.chatAbort = undefined;
      this.renderChatPanel();
    }
  }

  private abortChat() {
    this.cancelPendingCards();
    this.chatAbort?.abort();
  }

  /** Cancels every card still waiting for Apply/Cancel (Stop, Clear, a new model). */
  private cancelPendingCards() {
    for (const turn of this.chatTurns) {
      for (const card of turn.cards) {
        if (card.status == 'pending') {
          card.status = 'cancelled';
          card.resolve({status: 'cancelled'});
        }
      }
    }
  }

  private async applyCard(card: WriteCard) {
    if (card.status != 'pending') {
      return;
    }
    card.status = 'applying';
    this.renderChatPanel();
    const result = machineLocked()
        ? {status: 'error' as const, error: 'The tool table cannot be changed while a program runs or is held.'}
        : await applyCamWriteAction(card.action);
    card.status = result.status == 'applied' ? 'applied' : 'error';
    card.error = result.error;
    card.resolve(result);
    this.renderChatPanel();
  }

  private cancelCard(card: WriteCard) {
    if (card.status != 'pending') {
      return;
    }
    card.status = 'cancelled';
    card.resolve({status: 'cancelled'});
    this.renderChatPanel();
  }

  private clearChat() {
    this.abortDictation();
    this.cancelPendingCards();
    this.chatAbort?.abort();
    this.chatAbort = undefined;
    this.chatInFlight = false;
    this.chatTurns = [];
    this.replyExpanded = false;
    this.previousInteractionId = undefined;
    this.renderChatPanel();
  }

  // ---- Rendering

  private renderState() {
    this.syncFileMenus();
    this.renderSetup();
    this.renderPlan();  // lengths follow the display units
    const inches = isInchMode();
    const unit = inches ? 'in' : 'mm';
    const hasModel = !!this.model;

    this.clearBtn.disabled = !hasModel && !this.loading;
    this.stockBtn.disabled = !hasModel;
    this.workholdingBtn.disabled = !hasModel;
    this.downloadBtn.style.display = hasModel && this.fileTarget.kind == 'none' ? '' : 'none';
    this.loadingEl.style.display = this.loading ? 'flex' : 'none';
    this.emptyEl.style.display = !hasModel && !this.loading ? 'flex' : 'none';
    this.detailsEl.style.display = hasModel ? '' : 'none';

    if (!this.model) {
      this.titleEl.textContent = 'CAM';
      this.infoEl.replaceChildren();
      this.faceInfoEl.replaceChildren();
      this.partsEl.replaceChildren();
      this.renderChatPanel();
      return;
    }

    const m = this.model;
    const dx = formatStepLength(m.size[0], inches);
    const dy = formatStepLength(m.size[1], inches);
    const dz = formatStepLength(m.size[2], inches);
    const partLabel = `${m.parts.length} ${m.parts.length == 1 ? 'part' : 'parts'}`;
    const faceLabel = `${m.faces.length} ${m.faces.length == 1 ? 'face' : 'faces'}`;
    const edgeLabel = `${m.edges.length} ${m.edges.length == 1 ? 'edge' : 'edges'}`;

    this.titleEl.replaceChildren(document.createTextNode(m.fileName));
    if (this.edits.length) {
      // the model has edits ([R254])
      this.titleEl.append(panel('step-edits-badge', editsBadgeClass, editCountLabel(this.edits.length)));
    }

    const srcText = m.source == 'sd' ? `SD: ${m.sourcePath ?? m.fileName}`
        : m.source == 'dropbox' ? `Dropbox: ${m.sourcePath ?? m.fileName}`
        : m.sourcePath ? `Local file: ${m.sourcePath}` : 'Local file';
    const fmtRange = (a: number, b: number) => `${formatStepLength(a, inches)} .. ${formatStepLength(b, inches)} ${unit}`;

    this.infoEl.replaceChildren(
        panel('', cardHeaderClass, 'Model'),
        kvRow('File', m.fileName),
        kvRow('Source', srcText),
        kvRow('Size', `${dx} \u00d7 ${dy} \u00d7 ${dz} ${unit}`),
        kvRow('X bounds', fmtRange(m.bounds.min[0], m.bounds.max[0])),
        kvRow('Y bounds', fmtRange(m.bounds.min[1], m.bounds.max[1])),
        kvRow('Z bounds', fmtRange(m.bounds.min[2], m.bounds.max[2])),
        kvRow('Topology', `${partLabel} \u00b7 ${faceLabel} \u00b7 ${edgeLabel}`),
        ...this.renderEditRows(),
    );

    this.renderSelectionViews();
    this.renderParts();
    this.renderChatPanel();
  }

  private renderSelectionViews() {
    this.renderFaceInfo();
    this.renderSelectionBar();
    this.renderSetup();
  }

  /** The label at the bottom of the viewport describing the edge under the pointer ([R103]). */
  private renderHover(edge: StepEdge | undefined) {
    if (!edge) {
      this.hoverEl.style.display = 'none';
      this.hoverEl.textContent = '';
      return;
    }
    const inches = isInchMode();
    const unit = inches ? 'in' : 'mm';
    const geometry = edge.kind == 'circular' && edge.radius != undefined
        ? `${edge.closed ? 'Circle' : 'Arc'} R${formatStepLength(edge.radius, inches)}`
        : edge.kind == 'straight' ? 'Straight' : 'Curved';
    this.hoverEl.textContent = `Edge #${edge.id} \u00b7 ${geometry} \u00b7 ${formatStepLength(edge.length, inches)} ${unit}`;
    this.hoverEl.style.display = '';
  }

  private renderSelectionBar() {
    const fCount = this.selectedFaces.length;
    const eCount = this.selectedEdges.length;
    if (!this.model || (fCount == 0 && eCount == 0)) {
      this.selectionBarEl.style.display = 'none';
      this.selectionBarEl.replaceChildren();
      return;
    }
    const parts: string[] = [];
    if (fCount == 1) {
      parts.push(`Face #${this.selectedFaces[0].id}`);
    } else if (fCount > 1) {
      parts.push(`${fCount} faces`);
    }
    if (eCount == 1) {
      parts.push(`Edge #${this.selectedEdges[0].id}`);
    } else if (eCount > 1) {
      parts.push(`${eCount} edges`);
    }
    const labelEl = panel('', selectionBarTextClass, `Selected: ${parts.join(' \u00b7 ')}`);
    const barBtns: HTMLElement[] = [labelEl];
    if (eCount > 0) {
      barBtns.push(button('cam-select-contour', 'Contour', 'Select the full connected edge contour (or double-click an edge)',
          () => this.selectEdgeContour(), '', selectionBarBtnClass));
    }
    const inspectBtn = button('', 'Inspect', 'Show selection details', () => this.setSubTab('inspect'), '', selectionBarBtnClass);
    const clearBtn = button('', '\u00d7', 'Clear selection', () => this.clearAllSelection(), '', miniBtnClass);
    barBtns.push(inspectBtn, clearBtn);
    this.selectionBarEl.style.display = 'flex';
    this.selectionBarEl.replaceChildren(...barBtns);
  }

  /** Expands the currently selected edge(s) to their full connected contour(s) ([R103]). */
  private selectEdgeContour() {
    if (!this.model || this.selectedEdges.length == 0) {
      return;
    }
    const up = evaluateSetup(this.activeSetup(), this.model, this.plan.stock).basis[2];
    const expanded: number[] = [];
    for (const e of this.selectedEdges) {
      for (const id of traceEdgeContour(this.model, e.id, up)) {
        if (!expanded.includes(id)) {
          expanded.push(id);
        }
      }
    }
    if (expanded.length > 0) {
      this.applyEdgeSelection(expanded, 'replace', false);
    }
  }

  private renderFaceInfo() {
    if (!this.model) {
      this.faceInfoEl.replaceChildren();
      return;
    }
    const fCount = this.selectedFaces.length;
    const eCount = this.selectedEdges.length;

    if (fCount == 0 && eCount == 0) {
      this.faceInfoEl.replaceChildren(
          panel('', cardHeaderClass, 'Selection'),
          panel('', hintTextClass, 'Click a face or edge on the model (Shift+click to add) or ask the Assistant'),
      );
      return;
    }

    // Rich measurement panel in active units and work coordinates of the active setup ([R178]).
    const ev = evaluateSetup(this.activeSetup(), this.model, this.plan.stock);
    const items = buildMeasureItems(this.selectedFaces, this.selectedEdges, this.model,
        setupFrame(ev.basis, ev.modelToWork));
    const view = describeMeasurement(items, isInchMode());
    const deselectBtn = button('step-face-clear', '\u00d7', 'Clear selection',
        () => this.clearAllSelection(), '', miniBtnClass);
    const header: HTMLElement[] = [panel('', cardHeaderClass, view.title)];
    // one planar face, or one full cylinder (single or split) can be edited ([R250], [R257])
    const editable = eCount == 0 && this.baseModel
        ? editTargetForSelection(this.baseModel, this.selectedFaces.map(f => f.id))
        : undefined;
    if (editable) {
      const faceId = editable.face.id;
      const label = formatEditFaces(editable.faceIds).toLowerCase();
      const editBtn = button('step-face-edit', 'Edit', editable.kind == 'move'
          ? `Move ${label} along its normal (stored in the STEP file)`
          : `Change the diameter of ${label} (stored in the STEP file)`, () => this.openEditNumpad(faceId), '', miniBtnClass);
      editBtn.disabled = this.editsBusy || this.loading || machineLocked();
      header.push(editBtn);
    }
    header.push(deselectBtn);

    const rows: HTMLElement[] = [panel('', cardHeaderRowClass, header)];
    for (const section of view.sections) {
      if (section.title) {
        rows.push(panel('', measureSubheaderClass, section.title));
      }
      rows.push(...section.rows.map(r => kvRow(r.label, r.value)));
    }
    this.faceInfoEl.replaceChildren(...rows);
  }

  private renderParts() {
    if (!this.model) {
      this.partsEl.replaceChildren();
      return;
    }
    const rows: HTMLElement[] = [panel('', cardHeaderClass, `Parts (${this.model.parts.length})`)];
    this.model.parts.forEach((part, idx) => {
      const visible = this.partVisible[idx] ?? true;
      const swatch = panel('', swatchClass);
      if (part.color) {
        const [r, g, b] = part.color.map(c => Math.round(c * 255));
        swatch.style.backgroundColor = `rgb(${r}, ${g}, ${b})`;
      }
      const nameEl = panel('', partNameClass, `${part.name} (${part.faces.length}f / ${part.edges.length}e)`);
      nameEl.title = part.name;
      const toggleBtn = button(`step-part-${idx}`, visible ? 'Shown' : 'Hidden',
          `Toggle visibility of ${part.name}`, () => {
            const next = !(this.partVisible[idx] ?? true);
            this.partVisible[idx] = next;
            this.viewer?.setPartVisible(idx, next);
            this.renderParts();
          }, '', partToggleBtnClass);
      setToggled(toggleBtn, visible);
      rows.push(panel('', partRowClass, [swatch, nameEl, toggleBtn]));
    });
    this.partsEl.replaceChildren(...rows);
  }

  // ---- Setups & work coordinates ([R109]-[R114])

  private activeSetup(): CamSetup {
    return this.plan.setups.find(s => s.name == this.activeSetupName) ?? this.plan.setups[0];
  }

  private selectSetup(name: string) {
    if (!this.plan.setups.some(s => s.name == name)) return;
    const changed = name != this.activeSetupName;
    if (changed && (this.simActive || this.viewer?.isSimulatedStockActive())) {
      this.exitOpSimulation(true);  // the preview belongs to the other setup
    }
    this.activeSetupName = name;
    this.persistPlan();
    this.syncSetupOverlay();
    this.syncSubTabs();
    this.renderSetup();
    this.renderFaceInfo();
    this.renderPlan();  // the tab lists only this setup's operations ([R192])
  }

  /**
   * The setup's starting stock ([R190]) as a mesh in model coordinates, drawn instead of the placed
   * shared stock; undefined while it is the shared stock itself or still being computed. A new
   * setup or content key starts the computation (results for an older request are ignored) and
   * redraws when it is ready ([R193]).
   */
  private startingStockSolid(setup: CamSetup): StockSolidMesh | undefined {
    const model = this.model, bytes = this.stepBytes;
    this.startSolidShown = undefined;
    if (!model || !bytes) return undefined;
    if (this.startSolidModel !== model) {
      this.startSolids.clear();
      this.startSolidModel = model;
    }
    let key: string;
    try {
      key = inProcessKey(this.plan, model, setup.name);
    } catch {
      return undefined;
    }
    if (key == '') return undefined;  // no earlier setup with operations: the shared stock as placed
    const id = `${setup.name}\n${key}`;
    this.startSolidShown = id;
    const known = this.startSolids.get(id);
    if (known) return known.mesh;
    const entry: { pending: boolean, mesh?: StockSolidMesh, message?: string } = {pending: true};
    this.startSolids.set(id, entry);
    while (this.startSolids.size > 12) this.startSolids.delete(this.startSolids.keys().next().value!);
    const redraw = () => {
      // only while this setup and content are still shown; otherwise the result just stays cached
      if (this.model !== model || this.startSolids.get(id) !== entry) return;
      if (this.startSolidShown == id) this.syncSetupOverlay();
      this.renderSetup();
    };
    startingSolid(this.plan, model, bytes, setup.name).then(start => {
      entry.pending = false;
      if (start.message) entry.message = start.message;
      if (!start.fullStock) entry.mesh = {positions: start.mesh.vert, index: start.mesh.tri};
      redraw();
    }, err => {
      console.warn('Starting stock unavailable', err);
      entry.pending = false;
      redraw();
    });
    return undefined;
  }

  /** The header line about the active setup's starting stock ([R193], [M28]), if any. */
  private startSolidLine(setup: CamSetup): HTMLElement | undefined {
    const id = this.startSolidShown;
    const v = id?.startsWith(`${setup.name}\n`) && this.startSolidModel === this.model ? this.startSolids.get(id) : undefined;
    if (!v) return undefined;
    if (v.pending) return panel('cam-setup-start', hintTextClass, 'Computing the stock the earlier setups leave\u2026');
    return v.message ? panel('cam-setup-start', setupStartWarnClass, v.message) : undefined;
  }

  /**
   * The 3D view ([R193]): a setup tab (or the open Workholding dialog, [U90]) shows the model,
   * setup stock and fixture in the active setup's work frame; `Inspect` and the open Stock dialog
   * ([R195]) show the model and shared stock in model coordinates.
   */
  private syncSetupOverlay() {
    if (this.model) {
      const setup = this.activeSetup();
      const ev = evaluateSetup(setup, this.model, this.plan.stock);
      const workView = (this.subTab == 'setup' || !!this.workholdingDialog || !!this.setupDialog) && !this.stockDialog;
      const showFixture = workView;
      const solid = workView ? this.startingStockSolid(setup) : undefined;
      const bottomZ = solidBottomZ(ev, solid);
      // the workholding fixture against the clamped faces / stock up to the jaw top ([R191], [U90])
      const jaws = showFixture ? jawBoxesModel(setup, this.model, ev, bottomZ) : undefined;
      const fixture = showFixture ? fixtureGeometryModel(setup, this.model, ev, bottomZ) : undefined;
      this.viewer?.setSetupOverlay(ev, solid, jaws, fixture);
      this.viewer?.setWorkFrame(workView ? ev : undefined);
      // origin reference features and touch points while a setup tab is shown ([R185])
      this.viewer?.setOriginRefOverlay(workView ? originRefOverlay(setup, this.model, ev) : undefined);
    } else {
      this.viewer?.setSetupOverlay(undefined);
      this.viewer?.setWorkFrame(undefined);
      this.viewer?.setOriginRefOverlay(undefined);
    }
    // the Measure tab's Setup origin mode probes the active setup ([R186])
    publishActiveCamSetup(this.model ? {model: this.model, setup: this.activeSetup(), stock: this.plan.stock} : undefined);
  }

  private mutateActiveSetup(edit: (s: CamSetup) => void) {
    const cur = this.activeSetup();
    const copy = cloneSetup(cur, cur.name);
    edit(copy);
    if (isRoundStock(this.plan.stock.shape)) {
      copy.originXY = 'centre';
    }
    // an orientation edit the vise no longer fits clears the holding ([R191])
    if (copy.holding && this.model && holdingError(copy, this.model, evaluateSetup(copy, this.model, this.plan.stock))) {
      delete copy.holding;
    }
    const setups = this.plan.setups.map(s => s.name == copy.name ? copy : s);
    this.setPlan({...this.plan, setups});
  }

  /** Edits the plan's shared stock ([R188]); every setup's cached results go stale ([R133]). */
  private mutateStock(edit: (st: CamStock) => void) {
    const next: CamStock = {...this.plan.stock};
    edit(next);
    try {
      this.setPlan(withStock(this.plan, next, this.model));
    } catch {
      // the change would leave a setup's origin references unsolvable ([R183]): keep the stock
      this.setPlan(this.plan);
    }
  }

  /**
   * The setup tab's header ([R192]): a one-line summary (orientation, origin, holding) that expands
   * the orientation and origin editor ([R114]) with `Add setup` and `Remove` ([R194]), the origin
   * references and probing steps ([R185]) and `Generate G-code` for this setup ([R116]).
   */
  private renderSetup() {
    if (!this.model) {
      this.setupPane.replaceChildren();
      this.setupDialog?.shell.close();
      this.setupHeaderEl.replaceChildren(
          panel('cam-setup-empty', cardClass, [
            panel('', cardHeaderClass, 'No model loaded'),
            panel('', hintTextClass, 'Open a STEP file to plan setups, stock, work coordinates and operations.'),
          ]),
      );
      this.renderStockDialog();
      this.renderWorkholdingDialog();
      return;
    }

    const setup = this.activeSetup();
    const stock = this.plan.stock;
    const ev = evaluateSetup(setup, this.model, stock);
    const inches = isInchMode();

    // 1. Setup dialog button in the header action row; full summary stays in its tooltip ([U69], [R192])
    const summaryText = `${setup.name} (${setup.wcs}) \u00b7 ${describeOrientation(setup)} \u00b7 ${ev.originRefError ? describeOrigin(setup, stock.shape) : ev.zeroAt} \u00b7 ${describeHolding(setup.holding, inches)}`;
    const summary = button('cam-setup-summary', 'Setup', summaryText, () => this.openSetupDialog(), '', workholdingBtnClass);
    setToggled(summary, !!this.setupDialog);

    const pillBtn = (id: string, label: string, tip: string, active: boolean, onClick: () => void) => {
      const b = document.createElement('button');
      if (id) b.id = id;
      b.type = 'button';
      b.title = tip;
      b.textContent = label;
      b.className = active ? `${stockSegPillClass.name} ${stockSegPillActiveClass.name}` : stockSegPillClass.name;
      b.setAttribute('aria-pressed', String(active));
      setToggled(b, active);
      b.onclick = onClick;
      return b;
    };

    // 2. Borderless sheet header: setup name + live WCS/orientation pill badge ([U69], [R114], [P10])
    const setupHeaderRow = panel('', stockHeaderRowClass, [
      panel('cam-setup-title', stockHeaderTitleClass, setup.name),
      panel('cam-setup-badge', stockSizeBadgeClass, `${setup.wcs} \u00b7 ${describeOrientation(setup)}`),
    ]);

    // 3. Orientation (Z up + Rotate Z + Tilt)
    const axisBtns = UP_AXES.map(axis => {
      const label = axis.replace('-', '\u2212');
      const b = pillBtn('', label, `Set ${label} as machine +Z`,
          setup.up.kind == 'axis' && setup.up.axis == axis,
          () => this.mutateActiveSetup(s => {
            s.up = {kind: 'axis', axis: axis as UpAxis};
            clearSetupReview(s, 'up');  // set again ([R246])
          }));
      b.dataset.upAxis = axis;
      return b;
    });

    const rotBtns = ROTATION_DEGS.map(deg => {
      const b = pillBtn('', `${deg}\u00b0`, `Rotate ${deg} degrees about +Z`,
          setup.rotationDeg == deg,
          () => this.mutateActiveSetup(s => {
            s.rotationDeg = deg;
          }));
      b.dataset.rot = String(deg);
      return b;
    });

    const tiltAxis = setup.tilt?.axis ?? 'X';
    const tiltValue = tiltDeg(setup);
    const tiltAxisBtns = TILT_AXES.map(axis => {
      const b = pillBtn(`cam-setup-tilt-${axis.toLowerCase()}`, axis,
          `Tilt the part about the setup ${axis} axis`,
          tiltAxis == axis,
          () => this.mutateActiveSetup(s => {
            s.tilt = {axis, deg: tiltDeg(s)};
          }));
      b.dataset.tiltAxis = axis;
      return b;
    });
    const tiltBtn = document.createElement('button');
    tiltBtn.id = 'cam-setup-tilt-deg';
    tiltBtn.type = 'button';
    tiltBtn.title = `Tilt angle (\u00b1${MAX_TILT_DEG}\u00b0, 0 = none)`;
    tiltBtn.textContent = `${Number(tiltValue.toFixed(3))}\u00b0`;
    tiltBtn.className = tiltValue != 0
        ? `${setupTiltTileClass.name} ${setupTiltTileActiveClass.name}`
        : setupTiltTileClass.name;
    tiltBtn.setAttribute('aria-pressed', String(tiltValue != 0));
    setToggled(tiltBtn, tiltValue != 0);
    tiltBtn.onclick = () => {
      new Numpad(NumpadType.FLOAT, () => String(tiltValue), s => {
        const v = Number(s);
        if (!Number.isFinite(v) || Math.abs(v) > MAX_TILT_DEG) return;  // refused: -45..45 ([R179])
        this.mutateActiveSetup(st => {
          st.tilt = {axis: st.tilt?.axis ?? 'X', deg: v == 0 ? 0 : v};
        });
      });
    };

    const orientCard = panel('cam-setup-orient', setupGroupStackClass, [
      panel('', holdingGroupClass, [
        panel('', stockDimLabelClass, 'Z up'),
        panel('', setupSegTrack6Class, axisBtns),
      ]),
      panel('', holdingGroupClass, [
        panel('', stockDimLabelClass, 'Rotate Z'),
        panel('', stockSegTrack4Class, rotBtns),
      ]),
      panel('', holdingGroupClass, [
        panel('', stockDimLabelClass, 'Tilt'),
        panel('cam-setup-tilt', setupTiltRowClass, [
          panel('', stockSegTrackClass, tiltAxisBtns),
          tiltBtn,
        ]),
      ]),
    ]);

    // 4. Work origin (Visual top-down XY Origin Pad + Z origin); shared stock is edited in the Stock dialog ([R195])
    const isRound = isRoundStock(stock.shape);
    const activeXy: OriginXY = isRound ? 'centre' : setup.originXY;
    const xyAnchors: Array<{ xy: OriginXY, label: string, x: number, y: number }> = [
      {xy: 'back-left', label: 'Back-left', x: 0, y: 0},
      {xy: 'back', label: 'Back', x: 50, y: 0},
      {xy: 'back-right', label: 'Back-right', x: 100, y: 0},
      {xy: 'left', label: 'Left', x: 0, y: 50},
      {xy: 'centre', label: 'Centre', x: 50, y: 50},
      {xy: 'right', label: 'Right', x: 100, y: 50},
      {xy: 'front-left', label: 'Front-left', x: 0, y: 100},
      {xy: 'front', label: 'Front', x: 50, y: 100},
      {xy: 'front-right', label: 'Front-right', x: 100, y: 100},
    ];
    const activeXyLabel = isRound
        ? (stock.shape == 'tube' ? 'Centre (tube axis)' : 'Centre (cylinder axis)')
        : (xyAnchors.find(a => a.xy == activeXy)?.label ?? 'Centre');

    const xyAnchorBtn = (xy: OriginXY, label: string, xPct: number, yPct: number) => {
      const active = activeXy == xy;
      const b = document.createElement('button');
      b.type = 'button';
      b.title = `Set X0 Y0 at ${label.toLowerCase()}`;
      b.setAttribute('aria-label', label);
      b.setAttribute('aria-pressed', String(active));
      b.dataset.originXy = xy;
      b.disabled = isRound && xy != 'centre';
      b.className = active ? `${setupOriginNodeBtnClass.name} ${setupOriginNodeBtnActiveClass.name}` : setupOriginNodeBtnClass.name;
      b.style.left = `${xPct}%`;
      b.style.top = `${yPct}%`;
      setToggled(b, active);

      const sr = document.createElement('span');
      sr.className = srOnlyClass.name;
      sr.textContent = label;
      const dot = document.createElement('span');
      dot.className = active ? `${setupOriginNodeDotClass.name} ${setupOriginNodeDotActiveClass.name}` : setupOriginNodeDotClass.name;
      dot.setAttribute('aria-hidden', 'true');
      if (active) {
        dot.innerHTML = '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="8" y1="2.5" x2="8" y2="13.5"/><line x1="2.5" y1="8" x2="13.5" y2="8"/></svg>';
      }
      b.append(sr, dot);
      b.onclick = () => this.mutateActiveSetup(s => {
        s.originXY = xy;
      });
      return b;
    };

    const padSvg = document.createElement('div');
    padSvg.className = setupOriginStockSvgClass.name;
    padSvg.setAttribute('aria-hidden', 'true');
    if (isRound) {
      const bore = stock.shape == 'tube'
          ? '<circle cx="52" cy="52" r="22" fill="var(--card-bg)" stroke="var(--card-border)" stroke-width="1.6"/>'
          : '';
      padSvg.innerHTML = `<svg viewBox="0 0 104 104" width="100%" height="100%" fill="none"><line x1="52" y1="10" x2="52" y2="94" stroke="var(--card-border)" stroke-width="1.2" stroke-dasharray="3 3" stroke-opacity="0.75"/><line x1="10" y1="52" x2="94" y2="52" stroke="var(--card-border)" stroke-width="1.2" stroke-dasharray="3 3" stroke-opacity="0.75"/>${bore}</svg>`;
    } else {
      padSvg.innerHTML = '<svg viewBox="0 0 224 104" width="100%" height="100%" fill="none"><line x1="112" y1="10" x2="112" y2="94" stroke="var(--card-border)" stroke-width="1.2" stroke-dasharray="3 3" stroke-opacity="0.75"/><line x1="10" y1="52" x2="214" y2="52" stroke="var(--card-border)" stroke-width="1.2" stroke-dasharray="3 3" stroke-opacity="0.75"/></svg>';
    }

    const stockPadShape = isRound
        ? panel('', setupOriginStockRoundClass, [padSvg, xyAnchorBtn('centre', activeXyLabel, 50, 50)])
        : panel('', setupOriginStockRectClass, [padSvg, ...xyAnchors.map(a => xyAnchorBtn(a.xy, a.label, a.x, a.y))]);
    const xyControls = panel('cam-setup-origin-pad', setupOriginPadWrapClass, [stockPadShape]);

    const zOptions: Array<[OriginZ, string]> = [
      ['stock-top', 'Stock top'],
      ['model-top', 'Model top'],
      ['stock-bottom', 'Stock bottom'],
    ];
    const zControls = setup.up.kind == 'face'
        ? panel('cam-setup-z-locked', setupZLockedClass, `Z=0 fixed to Face #${setup.up.faceId}`)
        : panel('', stockSegTrack3Class, zOptions.map(([z, label]) => {
          const b = pillBtn('', label, `Set Z0 at ${label.toLowerCase()}`,
              setup.originZ == z,
              () => this.mutateActiveSetup(s => {
                s.originZ = z;
              }));
          b.dataset.originZ = z;
          return b;
        }));

    // the stock-box buttons of the axes the origin references fix are disabled ([R185])
    const fixed = referencedAxes(setup, ev);
    const xyFixed = fixed.has('X') && fixed.has('Y');
    if (xyFixed) xyControls.querySelectorAll('button').forEach(b => { b.disabled = true; });
    if (fixed.has('Z')) zControls.querySelectorAll('button').forEach(b => { b.disabled = true; });
    // read-only origin references and probing steps inside the Work origin group ([R185])
    const refsBlock = originRefsBlock(setup, this.model, ev, inches, () => this.mutateActiveSetup(s => {
      delete s.originRefs;
      clearSetupReview(s, 'origin');  // cleared = set again ([R246])
    }));
    const originCard = panel('cam-setup-origin', setupGroupStackClass, [
      ...(refsBlock ? [refsBlock] : []),
      panel('', holdingGroupClass, [
        panel('', setupOriginHeaderClass, [
          panel('', stockDimLabelClass, 'XY origin'),
          panel('cam-setup-origin-xy-label', xyFixed ? setupOriginActiveLabelMutedClass : setupOriginActiveLabelClass, activeXyLabel),
        ]),
        xyControls,
      ]),
      panel('', holdingGroupClass, [
        panel('', stockDimLabelClass, 'Z origin'),
        zControls,
      ]),
    ]);

    // 5. Add (a copy) and Remove ([R194]); work offsets follow tab order ([R110])
    const atMax = this.plan.setups.length >= MAX_SETUPS;
    const addBtn = document.createElement('button');
    addBtn.id = 'cam-setup-add';
    addBtn.type = 'button';
    addBtn.textContent = 'Add setup';
    addBtn.title = atMax ? TOO_MANY_SETUPS : 'Copy this setup into a new tab';
    addBtn.className = setupActionPillBtnClass.name;
    addBtn.disabled = atMax;
    addBtn.onclick = () => {
      const res = addSetupCopy(this.plan, setup.name);
      if (res.ok && res.setup) {
        this.activeSetupName = res.setup.name;
        this.setPlan(res.plan);
      }
    };
    const usedByOp = this.plan.operations.some(op => op.setup == setup.name);
    const removeBtn = document.createElement('button');
    removeBtn.id = 'cam-setup-remove';
    removeBtn.type = 'button';
    removeBtn.textContent = 'Remove';
    removeBtn.title = usedByOp ? 'Cannot remove a setup used by operations' : 'Remove this setup';
    removeBtn.className = setupActionDangerBtnClass.name;
    removeBtn.disabled = this.plan.setups.length <= 1 || usedByOp;
    removeBtn.onclick = () => {
      const res = removeSetup(this.plan, {name: setup.name});
      if (res.ok) this.setPlan(res.plan);
    };
    const actionsRow = panel('cam-setup-actions', setupActionsRowClass, [addBtn, removeBtn]);

    // workholding summary with Edit… opening the per-setup Workholding dialog ([R191], [R192], [U90])
    const holdingText = describeHolding(setup.holding, inches);
    const fullHoldingText = holdingText.startsWith('Holding:') ? holdingText : `Holding: ${holdingText}`;
    const holdingLabel = panel('cam-setup-holding', setupHoldingTextClass, fullHoldingText);
    holdingLabel.title = fullHoldingText;
    const holdingEditBtn = document.createElement('button');
    holdingEditBtn.id = 'cam-setup-holding-edit';
    holdingEditBtn.type = 'button';
    holdingEditBtn.textContent = 'Edit\u2026';
    holdingEditBtn.title = `Configure workholding for ${setup.name}`;
    holdingEditBtn.className = setupHoldingEditBtnClass.name;
    holdingEditBtn.onclick = () => this.openWorkholdingDialog();
    const holdingLine = panel('cam-setup-holding-row', setupHoldingStripClass, [holdingLabel, holdingEditBtn]);
    // references lost when the model changed ([R246], [M47])
    const reviewLine = setup.unresolvedRefs?.length
        ? panel('cam-setup-review', setupReviewClass,
            setup.unresolvedRefs.map(l => `${setup.name}: ${l} not found in the updated model`).join('\n'))
        : undefined;
    this.setupPane.replaceChildren(setupHeaderRow, orientCard, originCard, holdingLine, actionsRow);
    this.setupPane.style.display = '';
    if (this.setupDialog) {
      if (this.setupPane.parentElement != this.setupDialog.body) {
        this.setupDialog.body.replaceChildren(this.setupPane);
      }
    }

    this.workholdingBtn.disabled = false;
    this.workholdingBtn.title = `Configure workholding for ${setup.name}`;
    this.setupHeaderActionsEl.replaceChildren(summary, this.workholdingBtn, this.generateBtn);
    const startLine = this.subTab == 'setup' ? this.startSolidLine(setup) : undefined;
    this.setupHeaderEl.replaceChildren(this.setupHeaderActionsEl,
        ...(reviewLine ? [reviewLine] : []), ...(startLine ? [startLine] : []));
    this.renderStockDialog();
    this.renderWorkholdingDialog();
  }

  /**
   * Opens the per-setup Setup dialog ([U69], [R114], [R192]) with orientation, origin, origin
   * references, holding summary, and Add/Remove setup. Keeps [U63] in the setup's work frame.
   */
  private openSetupDialog() {
    if (!this.model || this.setupDialog) return;
    if (this.stockDialog) this.stockDialog.shell.close();
    if (this.workholdingDialog) this.workholdingDialog.shell.close();
    if (this.simActive || this.viewer?.isSimulatedStockActive()) {
      this.exitOpSimulation(true);
    }
    const body = panel('', stockSheetBodyClass);
    let shell!: DialogShell;
    shell = new DialogShell({
      body,
      contentId: 'cam-setup-dialog',
      contentCss: stockSheetDialogClass,
      modalCss: stockDialogModalClass,
      actions: [dialogButton('cam-setup-dialog-close', 'Close', () => shell.close(), 'primary', 'Close')],
      onClosed: () => {
        if (this.setupDialog?.shell === shell) {
          this.setupDialog = undefined;
          this.renderSetup();
          this.syncSetupOverlay();
        }
      },
    });
    this.setupDialog = {shell, body};
    this.renderSetup();
    this.syncSetupOverlay();
  }

  /** Opens the shared stock dialog ([U87], [R195]); the view shows the stock in model coordinates while it is open. */
  private openStockDialog() {
    if (!this.model || this.stockDialog) return;
    if (this.setupDialog) this.setupDialog.shell.close();
    if (this.workholdingDialog) this.workholdingDialog.shell.close();
    if (this.simActive || this.viewer?.isSimulatedStockActive()) {
      this.exitOpSimulation(true);
    }
    const body = panel('', stockSheetBodyClass);
    let shell!: DialogShell;
    shell = new DialogShell({
      body,
      contentId: 'cam-stock-dialog',
      contentCss: stockSheetDialogClass,
      modalCss: stockDialogModalClass,
      actions: [dialogButton('cam-stock-dialog-close', 'Done', () => shell.close(), 'primary', 'Close')],
      onClosed: () => {
        if (this.stockDialog?.shell === shell) {
          this.stockDialog = undefined;
          this.syncSetupOverlay();
        }
      },
    });
    this.stockDialog = {shell, body};
    this.renderStockDialog();
    this.syncSetupOverlay();
  }

  /** The stock controls of [R114] in the open stock dialog ([U87], [R195]): Size, shape, Auto/Fixed, sizes or margins. */
  private renderStockDialog() {
    const dlg = this.stockDialog;
    if (!dlg) return;
    if (!this.model) {
      dlg.shell.close();
      return;
    }
    const stock = this.plan.stock;
    const ev = evaluateSetup(this.activeSetup(), this.model, stock);
    const inches = isInchMode();
    const unit = inches ? 'in' : 'mm';
    const toDisp = (mm: number) => Number((inches ? mm / 25.4 : mm).toFixed(inches ? 4 : 2));
    const fromDisp = (v: number) => inches ? v * 25.4 : v;

    const shapeTile = (id: string, label: string, tip: string, svgBody: string, active: boolean, onClick: () => void) => {
      const btn = document.createElement('button');
      btn.id = id;
      btn.type = 'button';
      btn.title = tip;
      btn.className = active ? `${stockShapeTileClass.name} ${stockShapeTileActiveClass.name}` : stockShapeTileClass.name;
      btn.setAttribute('aria-pressed', String(active));
      setToggled(btn, active);
      const iconWrap = document.createElement('span');
      iconWrap.className = stockShapeIconClass.name;
      iconWrap.innerHTML = `<svg viewBox="0 0 44 36" width="40" height="32" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${svgBody}</svg>`;
      const lbl = document.createElement('span');
      lbl.className = stockShapeLabelClass.name;
      lbl.textContent = label;
      btn.append(iconWrap, lbl);
      btn.onclick = onClick;
      return btn;
    };

    const boxBtn = shapeTile(
      'cam-stock-box',
      'Box',
      'Rectangular box stock',
      '<polygon points="22,4 38,11 22,18 6,11" fill="currentColor" fill-opacity="0.14"/><polygon points="6,11 22,18 22,32 6,25" fill="currentColor" fill-opacity="0.06"/><polygon points="38,11 22,18 22,32 38,25" fill="currentColor" fill-opacity="0.22"/>',
      stock.shape == 'box',
      () => this.mutateStock(st => { st.shape = 'box'; }),
    );
    const cylBtn = shapeTile(
      'cam-stock-cylinder',
      'Cylinder',
      'Cylindrical stock',
      '<ellipse cx="22" cy="10" rx="14" ry="5.5" fill="currentColor" fill-opacity="0.18"/><path d="M8,10 V26 A14,5.5 0 0,0 36,26 V10" fill="currentColor" fill-opacity="0.09"/>',
      stock.shape == 'cylinder',
      () => this.mutateStock(st => { st.shape = 'cylinder'; }),
    );
    const tubeBtn = shapeTile(
      'cam-stock-tube',
      'Tube',
      'Hollow tube stock',
      '<path d="M8,10 V26 A14,5.5 0 0,0 36,26 V10" fill="currentColor" fill-opacity="0.09"/><ellipse cx="22" cy="10" rx="14" ry="5.5" fill="currentColor" fill-opacity="0.18"/><ellipse cx="22" cy="10" rx="6.5" ry="2.6" fill="var(--panel-bg)"/>',
      stock.shape == 'tube',
      () => this.mutateStock(st => { st.shape = 'tube'; }),
    );

    const pillBtn = (id: string, label: string, tip: string, active: boolean, onClick: () => void) => {
      const b = document.createElement('button');
      b.id = id;
      b.type = 'button';
      b.title = tip;
      b.textContent = label;
      b.className = active ? `${stockSegPillClass.name} ${stockSegPillActiveClass.name}` : stockSegPillClass.name;
      b.setAttribute('aria-pressed', String(active));
      setToggled(b, active);
      b.onclick = onClick;
      return b;
    };

    const autoBtn = pillBtn('cam-stock-auto', 'Auto', 'Size from model bounds plus margins', stock.mode == 'auto', () => this.mutateStock(st => {
      st.mode = 'auto';
    }));
    const fixedBtn = pillBtn('cam-stock-fixed', 'Fixed', 'Fixed stock dimensions', stock.mode == 'fixed', () => this.mutateStock(st => {
      st.mode = 'fixed';
      const es = ev.stock;
      if (st.lengthMm == undefined) st.lengthMm = Math.round(es.size[0] * 100) / 100;
      if (st.widthMm == undefined) st.widthMm = Math.round(es.size[1] * 100) / 100;
      if (st.diameterMm == undefined) {
        const d = es.diameter ?? Math.hypot(es.size[0], es.size[1]);
        st.diameterMm = Math.round(d * 100) / 100;
      }
      if (st.innerDiameterMm == undefined) {
        const id = es.innerDiameter ?? (st.diameterMm / 2);
        st.innerDiameterMm = Math.round(id * 100) / 100;
      }
      if (st.heightMm == undefined) st.heightMm = Math.round(es.height * 100) / 100;
    }));

    const numField = (id: string, label: string, mmVal: number, min: number, onCommit: (mm: number) => void, max = 10000) => {
      const btn = document.createElement('button');
      btn.id = id;
      btn.type = 'button';
      btn.className = stockDimTileClass.name;
      btn.title = `Set ${label} (${unit})`;
      const lblEl = document.createElement('span');
      lblEl.className = stockDimLabelClass.name;
      lblEl.textContent = label;
      const valEl = document.createElement('span');
      valEl.className = stockDimValueClass.name;
      valEl.textContent = `${toDisp(mmVal)} ${unit}`;
      btn.append(lblEl, valEl);
      btn.onclick = () => {
        new Numpad(NumpadType.FLOAT, () => String(toDisp(mmVal)), v => {
          const raw = Number(v.trim());
          if (!Number.isFinite(raw)) return;
          const mm = fromDisp(raw);
          if (mm < min || mm > max) return;
          onCommit(mm);
        });
      };
      return btn;
    };

    const stockFields: HTMLElement[] = [];
    if (stock.mode == 'auto') {
      stockFields.push(panel('', stockDimGrid3Class, [
        numField('cam-margin-side', 'Sides', stock.marginSideMm, 0, mm => this.mutateStock(st => { st.marginSideMm = mm; })),
        numField('cam-margin-top', 'Top', stock.marginTopMm, 0, mm => this.mutateStock(st => { st.marginTopMm = mm; })),
        numField('cam-margin-bottom', 'Bottom', stock.marginBottomMm, 0, mm => this.mutateStock(st => { st.marginBottomMm = mm; })),
      ]));
    } else if (stock.shape == 'tube') {
      const outerDia = stock.diameterMm ?? ev.stock.diameter ?? 10;
      const innerDia = stock.innerDiameterMm ?? ev.stock.innerDiameter ?? Math.max(0.1, outerDia / 2);
      stockFields.push(panel('', stockDimGrid2Class, [
        numField('cam-stock-diameter', 'Outer \u00d8', outerDia, 0.2, mm => this.mutateStock(st => {
          st.diameterMm = mm;
          if (st.innerDiameterMm != undefined && st.innerDiameterMm >= mm) {
            st.innerDiameterMm = Math.max(0.1, Math.round((mm - 0.1) * 100) / 100);
          }
        })),
        numField('cam-stock-inner-diameter', 'Inner \u00d8', innerDia, 0.1, mm => this.mutateStock(st => {
          st.innerDiameterMm = mm;
        }), Math.max(0.1, outerDia - 0.1)),
        numField('cam-stock-height', 'Height', stock.heightMm ?? ev.stock.height, 0.1, mm => this.mutateStock(st => { st.heightMm = mm; })),
        numField('cam-margin-top', 'Top +', stock.marginTopMm, 0, mm => this.mutateStock(st => { st.marginTopMm = mm; })),
      ]));
    } else if (stock.shape == 'cylinder') {
      stockFields.push(panel('', stockDimGrid3Class, [
        numField('cam-stock-diameter', 'Diameter', stock.diameterMm ?? ev.stock.diameter ?? 10, 0.1, mm => this.mutateStock(st => { st.diameterMm = mm; })),
        numField('cam-stock-height', 'Height', stock.heightMm ?? ev.stock.height, 0.1, mm => this.mutateStock(st => { st.heightMm = mm; })),
        numField('cam-margin-top', 'Top +', stock.marginTopMm, 0, mm => this.mutateStock(st => { st.marginTopMm = mm; })),
      ]));
    } else {
      stockFields.push(panel('', stockDimGrid2Class, [
        numField('cam-stock-length', 'Length X', stock.lengthMm ?? ev.stock.size[0], 0.1, mm => this.mutateStock(st => { st.lengthMm = mm; })),
        numField('cam-stock-width', 'Width Y', stock.widthMm ?? ev.stock.size[1], 0.1, mm => this.mutateStock(st => { st.widthMm = mm; })),
        numField('cam-stock-height', 'Height Z', stock.heightMm ?? ev.stock.height, 0.1, mm => this.mutateStock(st => { st.heightMm = mm; })),
        numField('cam-margin-top', 'Top +', stock.marginTopMm, 0, mm => this.mutateStock(st => { st.marginTopMm = mm; })),
      ]));
    }

    // Material selector bound to plan.material ([R195], [R271]) — full width, auto-recalculates feeds
    const profile = getMachineProfile();
    const matSelect = document.createElement('select');
    matSelect.id = 'cam-stock-material';
    matSelect.className = stockMaterialSelectClass.name;
    const noneOpt = document.createElement('option');
    noneOpt.value = '';
    noneOpt.textContent = `Default (${profile.materials[0]?.name ?? 'Aluminum (6061)'})`;
    matSelect.appendChild(noneOpt);
    const currentMat = (this.plan.material ?? '').trim();
    let foundCurrent = !currentMat;
    for (const m of profile.materials) {
      const opt = document.createElement('option');
      opt.value = m.name;
      opt.textContent = m.name;
      if (m.name.toLowerCase() == currentMat.toLowerCase()) {
        foundCurrent = true;
      }
      matSelect.appendChild(opt);
    }
    if (!foundCurrent && currentMat) {
      const customOpt = document.createElement('option');
      customOpt.value = currentMat;
      customOpt.textContent = currentMat;
      matSelect.appendChild(customOpt);
    }
    const matchedOpt = [...matSelect.options].find(o => o.value.toLowerCase() == currentMat.toLowerCase());
    matSelect.value = matchedOpt ? matchedOpt.value : '';
    matSelect.onchange = () => {
      const nextMat = matSelect.value || undefined;
      let nextPlan: MachiningPlan = {...this.plan, material: nextMat};
      if (nextPlan.operations.length > 0) {
        nextPlan = applyMachineFeedsToPlan(nextPlan, getMachineProfile());
      }
      this.setPlan(nextPlan);
      this.renderStockDialog();
    };

    const headerRow = panel('', stockHeaderRowClass, [
      panel('', stockHeaderTitleClass, 'Stock'),
      panel('', stockSizeBadgeClass, formatStockSize(ev, inches)),
    ]);

    dlg.body.replaceChildren(
      panel('cam-setup-stock', stockSheetSectionClass, [
        headerRow,
        panel('', stockMaterialRowClass, [
          panel('', stockFieldLabelClass, 'Material'),
          matSelect,
        ]),
        panel('', stockShapeGridClass, [boxBtn, cylBtn, tubeBtn]),
        panel('', stockSegTrackClass, [autoBtn, fixedBtn]),
        ...stockFields,
      ]),
    );
  }

  /**
   * Opens the per-setup Workholding dialog ([U90], [R191]). While open, [U63] stays in the active
   * setup's work frame with the fixture overlay drawn live.
   */
  private openWorkholdingDialog() {
    if (!this.model || this.workholdingDialog) return;
    if (this.setupDialog) this.setupDialog.shell.close();
    if (this.stockDialog) this.stockDialog.shell.close();
    if (this.simActive || this.viewer?.isSimulatedStockActive()) {
      this.exitOpSimulation(true);
    }
    this.workholdingError = undefined;
    const body = panel('', stockSheetBodyClass);
    let shell!: DialogShell;
    shell = new DialogShell({
      body,
      contentId: 'cam-workholding-dialog',
      contentCss: stockSheetDialogClass,
      modalCss: stockDialogModalClass,
      actions: [dialogButton('cam-workholding-dialog-close', 'Close', () => shell.close(), 'primary', 'Close')],
      onClosed: () => {
        if (this.workholdingDialog?.shell === shell) {
          this.workholdingDialog = undefined;
          this.workholdingError = undefined;
          this.syncSetupOverlay();
        }
      },
    });
    this.workholdingDialog = {shell, body};
    this.renderWorkholdingDialog();
    this.syncSetupOverlay();
  }

  /** Renders the active setup's workholding controls inside `#cam-workholding-dialog` ([U90], [R191]). */
  private renderWorkholdingDialog() {
    const dlg = this.workholdingDialog;
    if (!dlg) return;
    if (!this.model) {
      dlg.shell.close();
      return;
    }
    const setup = this.activeSetup();
    const ev = evaluateSetup(setup, this.model, this.plan.stock);
    const inches = isInchMode();
    const unit = inches ? 'in' : 'mm';
    const toDisp = (mm: number) => Number((inches ? mm / 25.4 : mm).toFixed(inches ? 4 : 2));
    const fromDisp = (v: number) => inches ? v * 25.4 : v;

    const curHolding = setup.holding;
    const applyHolding = (next: SetupHolding | undefined) => {
      if (!this.model) return;
      const copy = cloneSetup(setup, setup.name);
      if (next) copy.holding = next;
      else delete copy.holding;
      const err = holdingError(copy, this.model, evaluateSetup(copy, this.model, this.plan.stock));
      if (err) {
        this.workholdingError = err;
        this.renderWorkholdingDialog();
        return;
      }
      this.workholdingError = undefined;
      clearSetupReview(copy, 'clamp');
      const setups = this.plan.setups.map(s => s.name == copy.name ? copy : s);
      this.setPlan({...this.plan, setups});
    };

    const kindTile = (
      id: string,
      kind: 'none' | 'vise' | 'chuck' | 'other',
      label: string,
      tip: string,
      svgBody: string,
      active: boolean,
      onClick: () => void,
    ) => {
      const btn = document.createElement('button');
      btn.id = id;
      btn.type = 'button';
      btn.title = tip;
      btn.dataset.kind = kind;
      btn.className = active ? `${stockShapeTileClass.name} ${stockShapeTileActiveClass.name}` : stockShapeTileClass.name;
      btn.setAttribute('aria-pressed', String(active));
      setToggled(btn, active);
      const iconWrap = document.createElement('span');
      iconWrap.className = stockShapeIconClass.name;
      iconWrap.innerHTML = `<svg viewBox="0 0 44 36" width="40" height="32" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${svgBody}</svg>`;
      const lbl = document.createElement('span');
      lbl.className = stockShapeLabelClass.name;
      lbl.textContent = label;
      btn.append(iconWrap, lbl);
      btn.onclick = onClick;
      return btn;
    };

    const pillBtn = (id: string, label: string, tip: string, active: boolean, onClick: () => void) => {
      const b = document.createElement('button');
      b.id = id;
      b.type = 'button';
      b.title = tip;
      b.textContent = label;
      b.className = active ? `${stockSegPillClass.name} ${stockSegPillActiveClass.name}` : stockSegPillClass.name;
      b.setAttribute('aria-pressed', String(active));
      setToggled(b, active);
      b.onclick = onClick;
      return b;
    };

    const dimTile = (
      id: string,
      label: string,
      mmVal: number | undefined,
      onCommit: (mm: number | undefined) => void,
      opts: { allowEmpty?: boolean, placeholder?: string, allowNonPositive?: boolean } = {},
    ) => {
      const btn = document.createElement('button');
      btn.id = id;
      btn.type = 'button';
      btn.className = stockDimTileClass.name;
      btn.title = `Set ${label} (${unit})`;
      const lblEl = document.createElement('span');
      lblEl.className = stockDimLabelClass.name;
      lblEl.textContent = label;
      const valEl = document.createElement('span');
      valEl.className = stockDimValueClass.name;
      valEl.textContent = mmVal != undefined ? `${toDisp(mmVal)} ${unit}` : (opts.placeholder ?? '\u2014');
      btn.append(lblEl, valEl);
      btn.onclick = () => {
        new Numpad(NumpadType.FLOAT, () => mmVal != undefined ? String(toDisp(mmVal)) : '', v => {
          const trimmed = v.trim();
          if (opts.allowEmpty && (trimmed == '' || Number(trimmed) === 0)) {
            onCommit(undefined);
            return;
          }
          if (opts.allowNonPositive) {
            if (trimmed == '') {
              onCommit(0);
              return;
            }
            const raw = Number(trimmed);
            if (!Number.isFinite(raw)) {
              this.workholdingError = `${label} must be a number.`;
              this.renderWorkholdingDialog();
              return;
            }
            onCommit(fromDisp(raw));
            return;
          }
          const raw = Number(trimmed);
          if (!Number.isFinite(raw) || raw <= 0) {
            this.workholdingError = `${label} must be greater than 0.`;
            this.renderWorkholdingDialog();
            return;
          }
          onCommit(fromDisp(raw));
        });
      };
      return btn;
    };

    const activeKind: 'none' | 'vise' | 'chuck' | 'other' = !curHolding ? 'none' : curHolding.kind;

    const selectVise = (preset: 'kurt-4' | 'kurt-6' | 'custom') => {
      const prevVise = curHolding?.kind == 'vise' ? curHolding : undefined;
      const clampFaces: [ClampFace, ClampFace] = prevVise ? [prevVise.clampFaces[0], prevVise.clampFaces[1]] : ['stock:-Y', 'stock:+Y'];
      const jawHeightMm = prevVise?.jawHeightMm ?? (curHolding?.kind == 'chuck' ? curHolding.jawHeightMm : defaultJawHeight(ev));
      let next: ViseHolding;
      if (preset == 'kurt-4' || preset == 'kurt-6') {
        const spec = VISE_PRESETS[preset];
        next = {
          kind: 'vise',
          preset,
          clampFaces,
          jawHeightMm,
          jawWidthMm: spec.jawWidthMm,
          jawDepthMm: spec.jawDepthMm,
          ...(prevVise?.jawOffsetMm != undefined ? {jawOffsetMm: prevVise.jawOffsetMm} : {}),
        };
      } else {
        next = {
          kind: 'vise',
          preset: 'custom',
          clampFaces,
          jawHeightMm,
          ...(prevVise?.jawWidthMm != undefined ? {jawWidthMm: prevVise.jawWidthMm} : {}),
          jawDepthMm: prevVise?.jawDepthMm ?? DEFAULT_JAW_DEPTH_MM,
          ...(prevVise?.jawWidthMm != undefined && prevVise.jawOffsetMm != undefined ? {jawOffsetMm: prevVise.jawOffsetMm} : {}),
        };
      }
      // If a carried-over jawOffsetMm exceeds the new preset's overlap limit, reset to centered.
      if (next.jawOffsetMm != undefined && this.model) {
        const probe = cloneSetup(setup, setup.name);
        probe.holding = next;
        if (holdingError(probe, this.model, ev)) {
          delete next.jawOffsetMm;
        }
      }
      applyHolding(next);
    };

    const selectDefaultVise = () => {
      if (curHolding?.kind == 'vise') return;
      const ySpan = ev.workStockBounds.max[1] - ev.workStockBounds.min[1];
      const preset: 'kurt-4' | 'kurt-6' | 'custom' = ySpan <= VISE_PRESETS['kurt-4'].maxOpeningMm
        ? 'kurt-4'
        : ySpan <= VISE_PRESETS['kurt-6'].maxOpeningMm
          ? 'kurt-6'
          : 'custom';
      selectVise(preset);
    };

    const selectChuck = (jawCount: ChuckJawCount) => {
      const prevChuck = curHolding?.kind == 'chuck' ? curHolding : undefined;
      const chuckDiameterMm = prevChuck?.chuckDiameterMm ?? defaultChuckDiameterForStock(ev, jawCount);
      const jawHeightMm = prevChuck?.jawHeightMm ?? (curHolding?.kind == 'vise' ? curHolding.jawHeightMm : defaultJawHeight(ev));
      const jawWidthMm = prevChuck?.jawWidthMm ?? defaultChuckJawWidth(chuckDiameterMm);
      const next: ChuckHolding = {
        kind: 'chuck',
        jawCount,
        chuckDiameterMm,
        jawHeightMm,
        jawWidthMm,
        ...(prevChuck?.jawDepthMm != undefined ? {jawDepthMm: prevChuck.jawDepthMm} : {}),
        ...(prevChuck?.gripDiameterMm != undefined ? {gripDiameterMm: prevChuck.gripDiameterMm} : {}),
        ...(prevChuck?.angleOffsetDeg != undefined ? {angleOffsetDeg: prevChuck.angleOffsetDeg} : {}),
      };
      applyHolding(next);
    };

    const kindGrid = panel('cam-holding-kind', holdingKindGridClass, [
      kindTile(
        'cam-holding-kind-none',
        'none',
        'None',
        'No workholding fixture',
        '<rect x="9" y="6" width="26" height="24" rx="5" stroke-dasharray="3.5 3.5" fill="currentColor" fill-opacity="0.05"/><line x1="15" y1="24" x2="29" y2="12" stroke-opacity="0.7"/>',
        activeKind == 'none',
        () => applyHolding(undefined),
      ),
      kindTile(
        'cam-holding-kind-vise',
        'vise',
        'Vise',
        'Machinist vise (Kurt 4", Kurt 6", or custom)',
        '<rect x="4" y="25" width="36" height="5" rx="1.5" fill="currentColor" fill-opacity="0.16"/><rect x="6" y="10" width="8" height="15" rx="1.5" fill="currentColor" fill-opacity="0.22"/><rect x="30" y="10" width="8" height="15" rx="1.5" fill="currentColor" fill-opacity="0.22"/><rect x="14" y="6" width="16" height="15" rx="1" fill="currentColor" fill-opacity="0.10"/>',
        activeKind == 'vise',
        () => selectDefaultVise(),
      ),
      kindTile(
        'cam-holding-kind-chuck',
        'chuck',
        'Chuck',
        '3-jaw or 4-jaw chuck',
        '<circle cx="22" cy="18" r="13.5" fill="currentColor" fill-opacity="0.08"/><circle cx="22" cy="18" r="4.8" fill="currentColor" fill-opacity="0.14"/><rect x="19.5" y="4.8" width="5" height="8" rx="1" fill="currentColor" fill-opacity="0.28"/><rect x="19.5" y="4.8" width="5" height="8" rx="1" fill="currentColor" fill-opacity="0.28" transform="rotate(-120 22 18)"/><rect x="19.5" y="4.8" width="5" height="8" rx="1" fill="currentColor" fill-opacity="0.28" transform="rotate(120 22 18)"/>',
        activeKind == 'chuck',
        () => { if (curHolding?.kind != 'chuck') selectChuck(3); },
      ),
      kindTile(
        'cam-holding-kind-other',
        'other',
        'Other',
        'Toe clamps, fixture plate, or custom holding note',
        '<line x1="5" y1="29" x2="39" y2="29"/><rect x="23" y="17" width="14" height="12" rx="1" fill="currentColor" fill-opacity="0.10"/><rect x="7" y="17" width="5" height="12" rx="0.8" fill="currentColor" fill-opacity="0.18"/><rect x="8" y="12.5" width="20" height="4.5" rx="1.2" fill="currentColor" fill-opacity="0.26"/><line x1="17" y1="7" x2="17" y2="29"/><rect x="14.5" y="7" width="5" height="3" rx="0.8" fill="currentColor" fill-opacity="0.24"/>',
        activeKind == 'other',
        () => { if (curHolding?.kind != 'other') applyHolding({kind: 'other', note: 'Toe clamps'}); },
      ),
    ]);

    const holdingControls: HTMLElement[] = [];
    if (curHolding?.kind == 'vise') {
      const v: ViseHolding = curHolding;
      const isY = (v.clampFaces[0] == 'stock:-Y' && v.clampFaces[1] == 'stock:+Y')
        || (v.clampFaces[0] == 'stock:+Y' && v.clampFaces[1] == 'stock:-Y');
      const isX = (v.clampFaces[0] == 'stock:-X' && v.clampFaces[1] == 'stock:+X')
        || (v.clampFaces[0] == 'stock:+X' && v.clampFaces[1] == 'stock:-X');
      const hasModelFaces = !isY && !isX;

      const presetTrack = panel('', stockSegTrack3Class, [
        pillBtn('cam-holding-kurt-4', 'Kurt 4"', 'Kurt 4" machinist vise (101.6 mm jaws)', v.preset == 'kurt-4', () => selectVise('kurt-4')),
        pillBtn('cam-holding-kurt-6', 'Kurt 6"', 'Kurt 6" machinist vise (152.4 mm jaws)', v.preset == 'kurt-6', () => selectVise('kurt-6')),
        pillBtn('cam-holding-custom', 'Custom', 'Custom vise jaw dimensions', v.preset != 'kurt-4' && v.preset != 'kurt-6', () => selectVise('custom')),
      ]);

      const clampBtns: HTMLElement[] = [
        pillBtn('cam-holding-clamp-y', hasModelFaces ? '\u00b1Y' : 'Front / Back (\u00b1Y)', 'Clamp stock front and back (\u00b1Y)', isY, () => {
          const next: ViseHolding = {...v, clampFaces: ['stock:-Y', 'stock:+Y']};
          delete next.jawOffsetMm;
          applyHolding(next);
        }),
        pillBtn('cam-holding-clamp-x', hasModelFaces ? '\u00b1X' : 'Left / Right (\u00b1X)', 'Clamp stock left and right (\u00b1X)', isX, () => {
          const next: ViseHolding = {...v, clampFaces: ['stock:-X', 'stock:+X']};
          delete next.jawOffsetMm;
          applyHolding(next);
        }),
      ];
      if (hasModelFaces) {
        const fmtFace = (f: ClampFace) => typeof f == 'number' ? `#${f}` : `stock ${f.slice(6).replace('-', '\u2212')}`;
        clampBtns.push(pillBtn(
          'cam-holding-clamp-faces',
          `Faces ${fmtFace(v.clampFaces[0])}/${fmtFace(v.clampFaces[1])}`,
          'Keep clamped model faces',
          true,
          () => { this.workholdingError = undefined; this.renderWorkholdingDialog(); },
        ));
      }

      const presetSpec = v.preset == 'kurt-4' || v.preset == 'kurt-6' ? VISE_PRESETS[v.preset] : undefined;
      const effWidth = v.jawWidthMm ?? presetSpec?.jawWidthMm;
      holdingControls.push(
        presetTrack,
        panel('', hasModelFaces ? stockSegTrack3Class : stockSegTrackClass, clampBtns),
        panel('', stockDimGrid3Class, [
          dimTile('cam-holding-jaw-height', 'Grip height', v.jawHeightMm, mm => {
            if (mm != undefined) applyHolding({...v, jawHeightMm: mm});
          }),
          dimTile('cam-holding-jaw-width', 'Jaw width', effWidth, mm => {
            const next: ViseHolding = {...v};
            if (mm != undefined) {
              next.jawWidthMm = mm;
            } else {
              delete next.jawWidthMm;
              delete next.jawOffsetMm;
            }
            applyHolding(next);
          }, {allowEmpty: !presetSpec, placeholder: 'Auto'}),
          dimTile('cam-holding-jaw-depth', 'Jaw thick.', v.jawDepthMm ?? presetSpec?.jawDepthMm ?? DEFAULT_JAW_DEPTH_MM, mm => {
            if (mm != undefined) applyHolding({...v, jawDepthMm: mm});
          }),
        ]),
      );

      if (effWidth != undefined) {
        const vj = viseJaws(v, this.model, ev);
        const tangent: [number, number] = vj.ok ? jawTangent(vj.jaws[0]) : (isX ? [0, 1] : [1, 0]);
        const {span: stockSpan} = stockExtentAlong(ev, tangent);
        const alongX = Math.abs(tangent[0]) >= Math.abs(tangent[1]);
        const [negLabel, posLabel] = alongX ? ['Left', 'Right'] : ['Front', 'Back'];
        const edgeShift = Math.round(((effWidth - stockSpan) / 2) * 100) / 100;
        const negOffset = edgeShift == 0 ? 0 : -edgeShift;
        const posOffset = edgeShift;
        const curOffset = v.jawOffsetMm ?? 0;

        const setOffset = (mm: number) => {
          const next: ViseHolding = {...v};
          if (Math.abs(mm) <= 1e-6) delete next.jawOffsetMm;
          else next.jawOffsetMm = Math.round(mm * 1000) / 1000;
          applyHolding(next);
        };

        const negBtn = pillBtn(
          'cam-holding-pos-neg',
          negLabel,
          `Align part flush with ${negLabel.toLowerCase()} edge of jaws`,
          Math.abs(edgeShift) >= 0.05 && Math.abs(curOffset - negOffset) < 0.05,
          () => setOffset(negOffset),
        );
        const centerBtn = pillBtn(
          'cam-holding-pos-center',
          'Center',
          'Center part in the vise jaws',
          Math.abs(curOffset) < 0.05,
          () => setOffset(0),
        );
        const posBtn = pillBtn(
          'cam-holding-pos-pos',
          posLabel,
          `Align part flush with ${posLabel.toLowerCase()} edge of jaws`,
          Math.abs(edgeShift) >= 0.05 && Math.abs(curOffset - posOffset) < 0.05,
          () => setOffset(posOffset),
        );

        const offsetTile = dimTile(
          'cam-holding-jaw-offset',
          'Part offset',
          curOffset,
          mm => setOffset(mm ?? 0),
          {allowNonPositive: true},
        );

        holdingControls.push(
          panel('', holdingGroupClass, [
            panel('', stockDimLabelClass, 'Position in jaws'),
            panel('cam-holding-position', stockSegTrack3Class, [negBtn, centerBtn, posBtn]),
            offsetTile,
          ]),
        );
      }
    } else if (curHolding?.kind == 'chuck') {
      const c: ChuckHolding = curHolding;
      const jawCountTrack = panel('', stockSegTrackClass, [
        pillBtn('cam-holding-chuck-3', '3-Jaw', '3-jaw self-centering chuck', c.jawCount == 3, () => selectChuck(3)),
        pillBtn('cam-holding-chuck-4', '4-Jaw', '4-jaw chuck for round or square stock', c.jawCount == 4, () => selectChuck(4)),
      ]);
      const presetBtns = CHUCK_DIAMETER_PRESETS_MM.map(diaMm => {
        const label = inches ? `${Number((diaMm / 25.4).toFixed(2))}"` : `${diaMm} mm`;
        return pillBtn(
          `cam-holding-chuck-${diaMm}`,
          label,
          `Set chuck diameter to ${label}`,
          Math.abs(c.chuckDiameterMm - diaMm) < 0.05,
          () => applyHolding({...c, chuckDiameterMm: diaMm, jawWidthMm: defaultChuckJawWidth(diaMm)}),
        );
      });
      holdingControls.push(
        jawCountTrack,
        panel('', stockSegTrack4Class, presetBtns),
        panel('', stockDimGrid3Class, [
          dimTile('cam-holding-chuck-dia', 'Chuck \u00d8', c.chuckDiameterMm, mm => {
            if (mm != undefined) applyHolding({...c, chuckDiameterMm: mm});
          }),
          dimTile('cam-holding-jaw-height', 'Grip height', c.jawHeightMm, mm => {
            if (mm != undefined) applyHolding({...c, jawHeightMm: mm});
          }),
          dimTile('cam-holding-jaw-width', 'Jaw width', c.jawWidthMm ?? defaultChuckJawWidth(c.chuckDiameterMm), mm => {
            if (mm != undefined) applyHolding({...c, jawWidthMm: mm});
          }),
        ]),
      );
    } else if (curHolding?.kind == 'other') {
      const noteInput = document.createElement('input');
      noteInput.id = 'cam-holding-other-note';
      noteInput.type = 'text';
      noteInput.maxLength = 200;
      noteInput.className = holdingNoteInputClass.name;
      noteInput.placeholder = 'Fixture note (e.g. toe clamps, fixture plate)';
      noteInput.value = curHolding.note;
      noteInput.onchange = () => {
        const note = noteInput.value.trim().slice(0, 200);
        if (!note) {
          noteInput.value = curHolding.note;
          return;
        }
        applyHolding({kind: 'other', note});
      };
      holdingControls.push(
        panel('', holdingGroupClass, [
          panel('', stockDimLabelClass, 'Fixture note'),
          noteInput,
        ]),
      );
    }

    const badgeSummary = !curHolding
      ? 'None'
      : curHolding.kind == 'vise'
        ? `${curHolding.preset == 'kurt-4' ? 'Kurt 4"' : curHolding.preset == 'kurt-6' ? 'Kurt 6"' : 'Custom vise'} ${(curHolding.clampFaces[0] == 'stock:-Y' || curHolding.clampFaces[0] == 'stock:+Y') ? '\u00b1Y' : (curHolding.clampFaces[0] == 'stock:-X' || curHolding.clampFaces[0] == 'stock:+X') ? '\u00b1X' : 'Faces'}`
        : curHolding.kind == 'chuck'
          ? `${curHolding.jawCount}-jaw \u00d8${toDisp(curHolding.chuckDiameterMm)} ${unit}`
          : curHolding.note;
    const headerRow = panel('', stockHeaderRowClass, [
      panel('', stockHeaderTitleClass, 'Workholding'),
      panel('cam-workholding-badge', stockSizeBadgeClass, `${setup.name} \u00b7 ${badgeSummary}`),
    ]);

    const activeHoldingErr = this.workholdingError ?? holdingError(setup, this.model, ev);
    dlg.body.replaceChildren(
      panel('cam-workholding-section', stockSheetSectionClass, [
        headerRow,
        kindGrid,
        ...holdingControls,
        ...(activeHoldingErr ? [panel('cam-holding-error', setupStartWarnClass, activeHoldingErr)] : []),
      ]),
    );
  }

  // ---- Machining plan ([R106]-[R108])

  private setPlan(plan: MachiningPlan, persist = true) {
    // work offsets follow setup order ([R110])
    const numbered = withIndexWcs(plan.setups);
    if (numbered !== plan.setups) plan = {...plan, setups: numbered};
    if (plan.operations.length > 0) {
      plan = bindPlanToToolTable(plan, stepToolTable).plan;
    }
    this.plan = plan;
    this.planStatus = undefined;
    // previews and verdicts are keyed by content ([R133]): only those whose requests changed go stale
    this.verifyMemo.clear();
    this.opKeyMemo.clear();
    for (const setup of [...this.setupChecks.keys()]) {
      if (this.setupChecks.get(setup)!.key != this.currentVerifyKey(setup)) this.setupChecks.delete(setup);
    }
    this.exitOpSimulation(false);
    if (!plan.setups.some(s => s.name == this.activeSetupName)) {
      this.activeSetupName = plan.setups[0]?.name ?? 'Setup 1';
    }
    const validIds = new Set(plan.operations.map(o => o.id));
    for (const id of [...this.selectedOpIds]) {
      if (!validIds.has(id)) {
        this.selectedOpIds.delete(id);
      }
    }
    if (persist) {
      this.persistPlan();
    }
    this.syncSetupOverlay();
    this.renderSetup();
    this.renderFaceInfo();
    this.renderPlan();
    this.estimateMissingCycleTimes();
  }

  /** Accessor for the CAM live-simulation playback controller (used by tests). */
  camSimPlayer(): SimPlayer {
    return this.simPanel.player;
  }

  /** Exits simulated stock preview and returns the 3D viewport to the STEP CAD model ([R119], [R158]). */
  private exitOpSimulation(clearSelectedOps: boolean) {
    ++this.simToken;
    this.simActive = false;
    this.simOutcomeKey = undefined;
    this.simPanel.clear();
    this.simPanel.setShown(false);
    if (!this.loading) {
      this.loadingEl.style.display = 'none';
    }
    this.viewer?.setSimulatedStock(undefined);
    if (clearSelectedOps && this.selectedOpIds.size > 0) {
      this.selectedOpIds.clear();
      this.renderPlan();
    }
  }

  /** The selection's preview cache key: includes preceding same-setup ops for rest-aware previews ([R119], [R133], [R159]). */
  private opsSimCacheKey(ops: PlanOperation[]): string | undefined {
    if (!this.model || ops.length == 0) return undefined;
    const setup = ops[0].setup;
    if (ops.some(o => o.restMachining !== false) && ops.every(o => o.setup == setup)) {
      const selectedIds = new Set(ops.map(o => o.id));
      const setupOps = setupOperations(this.plan, setup);
      let lastIdx = -1;
      setupOps.forEach((o, idx) => {
        if (selectedIds.has(o.id)) lastIdx = idx;
      });
      if (lastIdx > 0) {
        const prefix = setupOps.slice(0, lastIdx + 1);
        const base = requestKey(this.plan, this.model, prefix);
        return base ? `${base}|sel:${ops.map(o => o.id).join(',')}` : undefined;
      }
    }
    return requestKey(this.plan, this.model, ops);
  }

  private simCacheGet(key: string) {
    const hit = this.simCache.get(key);
    if (hit) {  // most recently used last
      this.simCache.delete(key);
      this.simCache.set(key, hit);
    }
    return hit;
  }

  private simCacheSet(key: string, outcome: Extract<OpSimOutcome, { ok: true }>, verifyKey?: string) {
    this.simCache.delete(key);
    this.simCache.set(key, {outcome, ...(verifyKey != undefined && outcome.deviations ? {verifyKey} : {})});
    while (this.simCache.size > SIM_CACHE_MAX) {
      this.simCache.delete(this.simCache.keys().next().value!);
    }
  }

  private applyOpSimulation(outcome: Extract<OpSimOutcome, { ok: true }>, key?: string, autoPlay = false) {
    const viewer = this.ensureViewer();
    this.simPanel.clear();
    this.simActive = true;
    this.simOutcomeKey = key;
    this.hoverEl.style.display = 'none';
    viewer?.setSimulatedStock({
      evalSetup: outcome.evalSetup,
      stockMesh: outcome.stockMesh,
      gcodeModel: outcome.gcodeModel,
      showPaths: this.simShowPaths,
    });
    viewer?.setSimulatedStockVisible(this.simShowStock);
    // No label in the bar: the simulated operations and any warnings are in its tooltip
    const namesTitle = `Stock after: ${outcome.label}`;
    this.simBarEl.dataset.label = namesTitle;
    this.simBarEl.title = outcome.warnings.length > 0 ? `${namesTitle}\n${outcome.warnings.join('\n')}` : namesTitle;
    setToggled(this.simStockBtn, this.simShowStock);
    setToggled(this.simPathsBtn, this.simShowPaths);
    this.simPanel.setShown(true);
    // the Program tab's panel: loads of the simulated G-code in the plan's material ([R171])
    this.simPanel.load(outcome.gcodeModel, outcome.stockBox, {
      material: materialKc(this.plan.material),
      rapid: camSimRapidRates(),
      loads: this.simLoads.get(outcome.gcodeModel) ?? outcome.stockMesh.load,
    });
    if (autoPlay) {
      this.simPanel.player.play();
    }
  }

  /** Selects all supported operations of the active setup, simulates them, and starts live playback ([R158], [R193]). */
  private simulateActiveSetup() {
    if (this.generating || this.verifying || !this.model || !this.stepBytes) {
      return;
    }
    const ops = setupOperations(this.plan, this.activeSetup().name);
    if (ops.length == 0) {
      return;
    }
    if (this.subTab != 'setup') {
      this.subTab = 'setup';
      this.syncSubTabs();
      this.syncSetupOverlay();
    }
    this.selectedOpIds = new Set(ops.map(o => o.id));
    this.planStatus = undefined;
    this.renderPlan();

    const key = this.opsSimCacheKey(ops);
    if (this.simActive && key && this.simOutcomeKey == key) {
      if (!this.simPanel.player.isPlaying) {
        this.simPanel.player.play();
      }
      return;
    }
    this.runOpSimulation(ops, ops, key, true);
  }

  /** Highlights the union of faces & edges of the given operations on the STEP CAD model. */
  private highlightOperationsOnModel(ops: PlanOperation[]) {
    const faceIds = [...new Set(ops.flatMap(o => o.faceIds))];
    const edgeIds = [...new Set(ops.flatMap(o => o.edgeIds))];
    this.applyFaceSelection(faceIds, 'replace', false);
    this.applyEdgeSelection(edgeIds, 'replace', false);
    if (faceIds.length + edgeIds.length > 0) {
      this.viewer?.focusSelection();
    }
  }

  /**
   * Tapping an operation card toggles it in the multi-selection ([R108], [R119]):
   * - If no cards remain selected, returns to the STEP CAD model.
   * - With 1+ supported selected ops, generates & simulates their combined material removal on the
   *   setup's raw stock (caching per combination).
   * - When only stub ops are selected, highlights the union of their targets.
   */
  private toggleOperation(op: PlanOperation) {
    if (this.selectedOpIds.has(op.id)) {
      this.selectedOpIds.delete(op.id);
    } else {
      this.selectedOpIds.add(op.id);
    }

    if (this.selectedOpIds.size == 0) {
      const wasSim = this.simActive || !!this.viewer?.isSimulatedStockActive();
      this.planStatus = undefined;
      this.exitOpSimulation(false);
      if (!wasSim) {
        this.clearAllSelection();
      }
      this.renderPlan();
      return;
    }

    const selectedOps = this.plan.operations.filter(o => this.selectedOpIds.has(o.id));
    const uniqueSetups = [...new Set(selectedOps.map(o => o.setup))];
    if (uniqueSetups.length == 1 && uniqueSetups[0] != this.activeSetupName && this.plan.setups.some(s => s.name == uniqueSetups[0])) {
      this.activeSetupName = uniqueSetups[0];
      this.syncSetupOverlay();
      this.renderSetup();
    }

    const supported = selectedOps.filter(o => SUPPORTED_GENERATE_TYPES.has(o.type));
    const canSim = supported.length > 0 && !!this.model && !!this.stepBytes;
    if (!canSim) {
      this.exitOpSimulation(false);
      this.planStatus = supported.length == 0
          ? {kind: 'info', text: `Stock preview is available for face, adaptive, contour, pocket, slot, chamfer, drill, spot_drill and bore operations (${selectedOps[0].type} is a stub).`}
          : undefined;
      this.highlightOperationsOnModel(selectedOps);
      this.renderPlan();
      return;
    }

    this.planStatus = undefined;
    this.renderPlan();
    this.runOpSimulation(supported, selectedOps, this.opsSimCacheKey(supported), false);
  }

  private runOpSimulation(
      supported: PlanOperation[],
      selectedOps: PlanOperation[],
      key: string | undefined,
      autoPlay: boolean,
  ) {
    const cached = key ? this.simCacheGet(key) : undefined;
    if (cached) {
      ++this.simToken;
      if (!this.loading) {
        this.loadingEl.style.display = 'none';
      }
      this.applyOpSimulation(cached.outcome, key, autoPlay);
      return;
    }

    const token = ++this.simToken;
    const desc = supported.length == 1 ? supported[0].name : `${supported.length} operations`;
    this.loadingEl.textContent = `Generating toolpath for ${desc}\u2026`;
    this.loadingEl.style.display = 'flex';
    const model = this.model!;
    const plan = this.plan;
    // Op-card previews generate & simulate without running gouge/deviation checks ([R119], [R146])
    void simulatePlanOperations(plan, supported, model, this.stepBytes!, {
      gougeCheck: false,
      deviationCheck: false,
      onStage: (stage, detail) => {
        if (token != this.simToken) return;
        this.loadingEl.textContent = stage == 'starting' && detail ? detail  // earlier setups ([R190])
            : stage == 'generating' ? `Generating toolpath for ${desc}\u2026` : `Simulating ${desc}\u2026`;
      },
    }).then(outcome => {
      if (outcome.ok && this.model === model) {
        // results are content-keyed, so they are kept even when superseded ([R133])
        if (key) this.simCacheSet(key, outcome);
        if (this.recordOpCycleTimes(plan, model, outcome.opResults)) {
          this.renderPlan();
        }
      }
      if (token != this.simToken) {
        return;
      }
      if (!this.loading) {
        this.loadingEl.style.display = 'none';
      }
      if (!outcome.ok) {
        this.exitOpSimulation(false);
        this.planStatus = {kind: 'error', text: outcome.error};
        messages.error(`CAM preview: ${outcome.error}`);
        this.highlightOperationsOnModel(selectedOps);
        this.renderPlan();
        return;
      }
      this.applyOpSimulation(outcome, key, autoPlay);
    });
  }

  private planToolText(tool: PlanTool): string {
    if (tool.number != undefined && !tool.missing) {
      const label = `T${tool.number} \u00b7 ${tool.boundName ?? tool.description}`;
      return tool.matchStatus == 'partial' ? `${label} (partial)` : label;
    }
    return `Missing \u00b7 ${tool.description}`;
  }

  /** The active setup's operation cards ([R108], [R192]), numbered by their place in the plan. */
  private renderPlan() {
    const plan = this.plan;
    this.renderSubTabs();
    this.updateGenerateButton();
    const inches = isInchMode();
    const unit = inches ? 'in' : 'mm';
    const len = (mm: number) => `${formatStepLength(mm, inches)} ${unit}`;
    const nodes: HTMLElement[] = [];
    const setupName = this.activeSetup()?.name;
    const shown = plan.operations.filter(op => op.setup == setupName);

    if (shown.length == 0 && !plan.name && !this.planStatus) {
      this.planListEl = undefined;
      this.planContentEl.replaceChildren();
      return;
    }

    plan.operations.forEach((op, i) => {
      if (op.setup != setupName) return;
      const badge = this.renderVerifyBadge(op, i + 1, this.opDeviation(op));

      // label/value table ([R108]): predictable 2-column semantic rows (no Setup row)
      const cell = (label: string, value: string, wide = false, valueClass = planOpValueClass) => {
        const l = panel('', planOpLabelClass, label);
        const v = panel('', valueClass, value);
        if (wide) v.classList.add(planOpWideClass.name);
        return [l, v];
      };
      type KV = [string, string];
      const cells: HTMLElement[] = [];
      const addRow = (left?: KV, right?: KV) => {
        if (left && right) {
          cells.push(...cell(left[0], left[1]), ...cell(right[0], right[1]));
        } else if (left) {
          cells.push(...cell(left[0], left[1], true));
        } else if (right) {
          cells.push(...cell(right[0], right[1], true));
        }
      };

      const estTime = this.opCycleTimeDisplay(op);
      const spindle: KV | undefined = op.spindleRpm != undefined ? ['Spindle', `${Math.round(op.spindleRpm)} RPM`] : undefined;
      const feed: KV | undefined = op.feedMmPerMin != undefined
          ? ['Feed', inches ? `${(op.feedMmPerMin / 25.4).toFixed(1)} ipm` : `${Math.round(op.feedMmPerMin)} mm/min`]
          : undefined;
      const depth: KV | undefined = op.depthMm != undefined ? ['Depth', len(op.depthMm)] : undefined;
      const stepdown: KV | undefined = op.stepdownMm != undefined ? ['Stepdown', len(op.stepdownMm)] : undefined;
      const peck: KV | undefined = op.peckDepthMm != undefined && op.type == 'drill' ? ['Peck', len(op.peckDepthMm)] : undefined;
      const start: KV | undefined = op.startZ != undefined && (op.type == 'drill' || op.type == 'spot_drill') ? ['Start', `Z${len(op.startZ)}`] : undefined;
      const chamfer: KV | undefined = op.chamferWidthMm != undefined && op.type == 'chamfer' ? ['Chamfer', len(op.chamferWidthMm)] : undefined;
      const extraDepth: KV | undefined = op.extraDepthMm != undefined && op.type == 'chamfer' ? ['Extra depth', len(op.extraDepthMm)] : undefined;
      const pitch: KV | undefined = op.threadPitchMm != undefined && op.type == 'thread_mill' ? ['Pitch', len(op.threadPitchMm)] : undefined;
      const majorDia: KV | undefined = op.threadMajorDiameterMm != undefined && op.type == 'thread_mill' ? ['Major \u00d8', len(op.threadMajorDiameterMm)] : undefined;
      const hand: KV | undefined = op.threadHand == 'left' && op.type == 'thread_mill' ? ['Hand', 'Left'] : undefined;
      const angle: KV | undefined = op.surfaceAngleDeg != undefined && op.type == 'surface_3d' ? ['Angle', `${Math.round(op.surfaceAngleDeg)}\u00b0`] : undefined;
      const stepover: KV | undefined = op.stepoverPercent != undefined
          && op.type != 'contour' && op.type != 'chamfer' && op.type != 'drill'
          && op.type != 'spot_drill' && op.type != 'ream' && op.type != 'engrave'
          ? ['Stepover', `${Math.round(op.stepoverPercent)}%`]
          : undefined;
      const leave: KV | undefined = op.stockToLeaveMm != undefined ? ['Leave', len(op.stockToLeaveMm)] : undefined;
      const cut: KV | undefined = op.cutDirection && op.type != 'drill' && op.type != 'spot_drill' && op.type != 'ream' && op.type != 'engrave'
          ? ['Cut', op.cutDirection == 'conventional' ? 'Conv' : op.cutDirection == 'both' ? 'Both' : 'Climb']
          : undefined;
      const side: KV | undefined = op.side && op.type != 'chamfer' && op.type != 'face' && op.type != 'drill'
          && op.type != 'spot_drill' && op.type != 'bore' && op.type != 'ream' && op.type != 'engrave' && op.type != 'surface_3d'
          ? ['Side', op.side == 'inside' ? 'Inside' : 'Outside']
          : undefined;
      const tol: KV | undefined = op.toleranceMm != undefined ? ['Tol', `\u00b1${len(op.toleranceMm)}`] : undefined;
      const retract: KV | undefined = op.keepToolDown === false ? ['Retract', 'Each pass'] : undefined;
      const rest: KV | undefined = op.restMachining === false ? ['Rest', 'Off'] : undefined;
      const cornerPeel: KV | undefined = op.type == 'slot' && op.cornerPeel ? ['Corner peel', 'On'] : undefined;
      const finishPass: KV | undefined = op.type == 'adaptive' && op.finishPass === false ? ['Finish pass', 'Off'] : undefined;
      const feedOpt: KV | undefined = op.feedOptimize ? ['Feed opt', feedOptText(op)] : undefined;

      // 1. Identity & estimated run time
      addRow(['Type', operationTypeLabel(op.type)], estTime ? ['Est. time', estTime] : undefined);
      // 2. Tool (full width; [R108], [R139], [R268])
      const toolClass = op.tool.missing
          ? planOpToolMissingClass
          : op.tool.matchStatus == 'partial' ? planOpToolPartialClass : planOpToolClass;
      const toolCells = cell('Tool', this.planToolText(op.tool), true, toolClass);
      if (op.tool.missing) {
        toolCells[1].title = 'No matching tool in the global tool table';
      } else if (op.tool.matchStatus == 'partial' && op.tool.matchDiffs?.length) {
        toolCells[1].title = `Partial match: ${describeToolDiffs(op.tool.matchDiffs, inches)}`;
      }
      cells.push(...toolCells);
      // targets lost when the model changed ([R246], [M47])
      if (op.unresolvedRefs?.length) {
        cells.push(...cell('Review', `${op.unresolvedRefs.join(', ')} not found in the updated model`, true, planOpReviewClass));
      }
      // 3. Speeds
      addRow(spindle, feed);
      // 4. Depth / cut size
      if (op.type == 'chamfer') {
        addRow(chamfer, extraDepth);
        if (depth) addRow(depth, stepdown);
      } else if (op.type == 'drill') {
        addRow(depth, peck ?? stepdown);
      } else {
        addRow(depth, stepdown);
      }
      addRow(start);  // drill / spot drill start height override ([R230])
      // 5. Thread / 3D surface geometry
      addRow(pitch, majorDia);
      addRow(angle, hand);
      // 6. Stepover & stock to leave
      addRow(stepover, leave);
      // 7. Cut direction & side
      addRow(cut, side);
      // 8. Tolerance, retract, rest & load options
      const extras: KV[] = [tol, retract, rest, cornerPeel, finishPass, feedOpt].filter((x): x is KV => x != undefined);
      for (let k = 0; k < extras.length; k += 2) addRow(extras[k], extras[k + 1]);

      const table = panel('', planOpTableClass, cells);

      const reviewBadge = op.unresolvedRefs?.length ? panel('', planOpReviewBadgeClass, 'Review') : undefined;
      if (reviewBadge) {
        reviewBadge.classList.add('camPlanOpReview');
        reviewBadge.title = op.unresolvedRefs!.map(l => `${l} not found in the updated model`).join('\n');
      }
      const card = panel('', planOpClass, [
        panel('', planOpHeadClass, [
          panel('', planOpNumClass, String(i + 1)),
          panel('', planOpNameClass, op.name),
          ...(reviewBadge ? [reviewBadge] : []),
          badge,
        ]),
        table,
      ]);
      card.classList.add('camPlanOp');
      card.dataset.opId = String(op.id);
      if (this.selectedOpIds.has(op.id)) card.classList.add(planOpSelectedClass.name);
      card.onclick = () => this.toggleOperation(op);
      nodes.push(card);
    });

    const children: HTMLElement[] = [];
    const missingInSetup = uniqueMissingTools(plan, setupName, false);
    if (missingInSetup.length > 0) {
      const createBtn = button('cam-missing-tools-create', 'Create\u2026', 'Create missing tools in the global tool table',
          () => this.openToolMatchDialog(this.model?.fileName ?? 'Plan'), '', setupSmallBtnClass);
      const toolsBtn = button('cam-missing-tools-open', 'Tools', 'Open the global Tools tab',
          () => selectTab(TAB_TOOLS), '', setupSmallBtnClass);
      children.push(panel('cam-missing-tools', missingToolsBarClass, [
        panel('', missingToolsTextClass,
            `Missing ${missingInSetup.length == 1 ? 'tool' : 'tools'}: ${missingInSetup.map(t => t.description).join(', ')}`),
        panel('', missingToolsActionsClass, [createBtn, toolsBtn]),
      ]));
    }
    // re-rendering (e.g. after tapping a card) keeps the list where the user scrolled it
    const scrollTop = this.planListEl?.scrollTop ?? 0;
    this.planListEl = panel('', planListClass, nodes);
    children.push(this.planListEl);
    if (this.planStatus) {
      children.push(panel('cam-plan-status',
          this.planStatus.kind == 'error' ? planStatusErrorClass : planStatusInfoClass,
          this.planStatus.text));
    }
    this.planContentEl.replaceChildren(...children);
    this.planListEl.scrollTop = scrollTop;
  }

  /** Simulate, Verify & Generate G-code in the top bar: enabled with a supported operation. */
  private updateGenerateButton() {
    const hasSupported = this.plan.operations.some(o => SUPPORTED_GENERATE_TYPES.has(o.type));
    // Simulate, Verify and Generate act on the selected setup only ([R193])
    const setupName = this.activeSetup()?.name ?? '';
    const setupSupported = setupOperations(this.plan, setupName).length > 0;
    const noneHint = (verb: string) => hasSupported
        ? `${setupName} has no supported operations to ${verb}; select another setup`
        : `Add a face, adaptive, contour, pocket, slot, chamfer, drill, spot_drill or bore operation to ${verb}`;
    this.simulateBtn.title = setupSupported ? `Animate live stock removal for ${setupName}` : noneHint('simulate');
    this.simulateBtn.disabled = this.verifying || this.generating || !setupSupported || !this.model || !this.stepBytes;

    this.verifyBtn.textContent = this.verifying ? 'Verifying\u2026' : 'Verify';
    this.verifyBtn.title = setupSupported ? `Check gouges and leftover material for ${setupName}` : noneHint('verify');
    this.verifyBtn.disabled = this.verifying || this.generating || !setupSupported || !this.model || !this.stepBytes;

    this.generateBtn.textContent = this.generating ? 'Posting\u2026' : 'Post';
    // One program per setup: Post targets the active setup only ([R116], [E120])
    const genSetup = this.activeSetup()?.name ?? '';
    const multiSetup = this.plan.setups.length > 1;
    const genSupported = setupOperations(this.plan, genSetup).length > 0;
    // references lost in a model change block the setup's program until set again ([R246], [M49])
    const needsReview = setupNeedsReview(this.plan, genSetup);
    // stored model edits the model lacks block the program ([R253], [M53])
    const editsMissing = this.failedEdits.length > 0;
    // unmatched model tools block posting until created in the global tool table ([R116], [R268], [M63])
    const missingTools = uniqueMissingTools(this.plan, genSetup, true);
    const hasMissingTools = missingTools.length > 0;
    this.generateBtn.title = editsMissing
        ? 'Model edits not applied: remove them before generating'
        : needsReview
        ? `${genSetup} has references to review: set them again before generating`
        : hasMissingTools
        ? `Create missing tools in the tool table before posting: ${missingTools.map(t => t.description).join(', ')}`
        : genSupported
            ? (multiSetup ? `Post G-code for ${genSetup} and open in Program` : 'Post G-code and open in Program')
            : hasSupported
                ? `${genSetup} has no supported operations to generate; select another setup`
                : 'Add a face, adaptive, contour, pocket, slot, chamfer, drill, spot_drill or bore operation to generate G-code';
    this.generateBtn.disabled = this.generating || this.verifying || !genSupported || needsReview || editsMissing || hasMissingTools || !this.model || !this.stepBytes || machineLocked();
  }

  /** Where a setup starts after the earlier setups ([R190]), warning when it falls back to the full stock. */
  private async inProcessStart(plan: MachiningPlan, model: StepModel, bytes: Uint8Array, setupName: string) {
    try {
      const start = await setupStart(plan, model, bytes, setupName);
      if (start.message) messages.warning(`CAM: ${start.message}`);
      return start;
    } catch (e) {
      console.warn('In-process stock unavailable', e);
      return undefined;
    }
  }

  /** On-demand deviation analysis (gouge + leftover) of the selected setup's supported operations ([R146], [R193]). */
  private async verifyPlan() {
    if (this.verifying || this.generating || !this.model || !this.stepBytes) {
      return;
    }
    const model = this.model;
    const bytes = this.stepBytes;
    const plan = this.plan;
    const active = this.activeSetup().name;
    const setupsToCheck = plan.setups
        .filter(s => s.name == active)
        .map(s => ({name: s.name, ops: setupOperations(plan, s.name)}))
        .filter(s => s.ops.length > 0);
    if (setupsToCheck.length == 0) {
      return;
    }
    const token = ++this.verifyToken;
    this.verifying = true;
    this.planStatus = undefined;
    this.renderPlan();

    try {
      for (const {name: setupName, ops} of setupsToCheck) {
        const key = setupVerifyKey(plan, model, setupName);
        const start = await this.inProcessStart(plan, model, bytes, setupName);
        const outcome = await generateContourGCode({...plan, operations: ops}, model, bytes, {
          gougeCheck: true,
          deviationCheck: true,
          planCheck: true,
          ...(start?.request ? {startSolid: start.request} : {}),
        });
        if (token != this.verifyToken || this.model !== model) {
          return;
        }
        if (!outcome.ok) {
          const errMsg = outcome.error || 'Could not verify plan.';
          this.planStatus = {kind: 'error', text: errMsg};
          messages.error(`CAM verify: ${errMsg}`);
          return;
        }
        if (key != undefined && key == this.currentVerifyKey(setupName)) {
          this.setChecks(setupName, {
            key,
            opResults: outcome.operations.filter(o => o.status != 'skipped'),
            gouge: outcome.gouge,
            leftover: outcome.leftover,
          });
        }
      }
    } finally {
      if (token == this.verifyToken) {
        this.verifying = false;
        this.renderPlan();
      }
    }
  }

  private async generateGCode() {
    if (this.generating || this.verifying || !this.model || !this.stepBytes || machineLocked()) {
      return;
    }

    // Offline: generate from the cached tool table, which is neither read nor replaced ([R225])
    const offline = isOffline();

    // Ensure the controller tool table has been read at least once (e.g. immediate click right after startup)
    if (!toolTableReported && !offline) {
      await Promise.race([
        refreshTools().catch(() => undefined),
        new Promise<void>(resolve => setTimeout(resolve, 2000)),
      ]);
      if (this.generating || this.verifying || !this.model || !this.stepBytes || machineLocked()) {
        return;
      }
    }

    // One program per setup ([R116]): only the active setup's operations, tools and work offset.
    // Post never modifies or replaces the global tool table ([R116], [R139]); unmatched tools block posting.
    const setupName = this.activeSetup().name;
    const plan = setupPlan(this.plan, setupName);
    if (setupOperations(plan, setupName).length == 0
        || setupNeedsReview(this.plan, setupName)
        || uniqueMissingTools(this.plan, setupName, true).length > 0) {
      return;
    }

    this.generating = true;
    this.planStatus = undefined;
    this.renderPlan();
    void this.planFile?.flush('generate');  // SD files are saved on Generate, without waiting ([R141])
    void this.stepSaver?.flush('generate');  // and the STEP file's edit block ([R252])

    const model = this.model;
    const start = await this.inProcessStart(this.plan, model, this.stepBytes, setupName);
    const outcome = await generateContourGCode(plan, model, this.stepBytes,
        start?.request ? {startSolid: start.request} : {});
    this.generating = false;

    if (!outcome.ok) {
      const errMsg = outcome.error || 'Could not generate G-code.';
      this.planStatus = {kind: 'error', text: errMsg};
      messages.error(`CAM generate: ${errMsg}`);
      this.renderPlan();
      return;
    }

    if (this.model === model) {
      this.recordOpCycleTimes(plan, model, outcome.operations);
    }

    const okCount = outcome.operations.filter(o => o.status == 'ok').length;
    const skippedCount = outcome.operations.filter(o => o.status == 'skipped').length;
    const secs = outcome.seconds != undefined ? ` in ${outcome.seconds.toFixed(1)} s` : '';
    const skipNote = skippedCount > 0 ? ` (${skippedCount} skipped)` : '';
    const info = `Generated ${okCount} ${okCount == 1 ? 'op' : 'ops'}${plan.setups.length > 1 ? ` for ${setupName}` : ''}${skipNote}${secs}`;
    this.planStatus = {kind: 'info', text: info};
    messages.info(`CAM: ${info} \u2192 ${outcome.fileName}`);
    const startStock = start && !start.plain ? start.stockBox : undefined;
    if (offline || isOffline()) {
      // Program is locked offline: load the program there, stay on CAM ([R225])
      const ready = `${outcome.fileName} is loaded in Program; run it once FluidNC is connected`;
      this.planStatus = {kind: 'info', text: ready};
      messages.info(ready);
      this.renderPlan();
      if (startStock) {
        loadGeneratedGCode(outcome.fileName, outcome.gcode, true, startStock);
      } else {
        loadGeneratedGCode(outcome.fileName, outcome.gcode, true);
      }
      return;
    }
    this.renderPlan();
    selectTab(TAB_PROGRAM);
    if (startStock) {
      loadGeneratedGCode(outcome.fileName, outcome.gcode, true, startStock);
    } else {
      loadGeneratedGCode(outcome.fileName, outcome.gcode, true);
    }
  }

  private renderCard(card: WriteCard): HTMLElement {
    const el = panel('', writeCardClass);
    el.appendChild(panel('', writeCardTextClass, card.action.description));
    if (card.status == 'pending') {
      const apply = button('', 'Apply', `Apply: ${card.action.description}`, () => void this.applyCard(card), '', writeCardApplyClass);
      const cancel = button('', 'Cancel', 'Cancel this change', () => this.cancelCard(card), '', writeCardBtnClass);
      apply.classList.add('camCardApply');
      cancel.classList.add('camCardCancel');
      el.appendChild(panel('', writeCardActionsClass, [apply, cancel]));
    } else {
      const status = panel('', card.status == 'error' ? writeCardErrorClass : writeCardStatusClass, cardStatusText(card));
      el.appendChild(status);
    }
    return el;
  }

  private renderChatPanel() {
    const hasKey = Boolean(preferences.geminiApiKey());
    this.noKeyEl.style.display = hasKey ? 'none' : '';
    this.chatActiveEl.style.display = hasKey ? '' : 'none';
    if (!hasKey) {
      if (this.dictationState != 'idle') {
        this.abortDictation();
      }
      return;
    }

    this.renderSelectionBar();
    const dictating = this.dictationState == 'connecting' || this.dictationState == 'listening';
    this.chatMicBtn.disabled = this.chatInFlight || this.dictationState == 'stopping';
    this.chatMicBtn.dataset.state = this.dictationState;
    if (!dictating) this.chatMicBtn.style.removeProperty('--mic-level');
    this.chatSendBtn.disabled = this.dictationState == 'stopping';
    this.chatMicBtn.setAttribute('aria-pressed', dictating ? 'true' : 'false');
    const micTitle = this.dictationState == 'listening'
        ? 'Stop dictation'
        : this.dictationState == 'connecting'
            ? 'Connecting microphone\u2026'
            : 'Dictate prompt';
    this.chatMicBtn.title = micTitle;
    this.chatMicBtn.setAttribute('aria-label', micTitle);
    this.chatMicBtn.classList.toggle(chatMicActiveClass.name, dictating);
    this.chatInput.classList.toggle(chatInputListeningClass.name, dictating);
    this.chatInput.placeholder = this.dictationState == 'listening'
        ? 'Listening\u2026'
        : this.dictationState == 'connecting'
            ? 'Connecting microphone\u2026'
            : this.chatPlaceholder;

    this.chatSendBtn.textContent = this.chatInFlight ? 'Stop' : 'Send';
    this.chatSendBtn.title = this.chatInFlight ? 'Cancel request' : 'Send message to CAM assistant';
    this.chatClearBtn.disabled = this.chatTurns.length == 0 && !this.chatInFlight && !dictating;

    const latest = this.chatTurns[this.chatTurns.length - 1];
    if (!latest) {
      this.agentCardsEl.style.display = 'none';
      this.agentCardsEl.replaceChildren();
      this.agentStatusEl.style.display = 'none';
      this.agentStatusEl.replaceChildren();
      this.agentReplyEl.style.display = 'none';
      this.agentReplyEl.replaceChildren();
      return;
    }

    // Active/recent tool-table confirmation cards from the latest turn ([R105])
    if (latest.cards.length > 0) {
      this.agentCardsEl.style.display = '';
      this.agentCardsEl.replaceChildren(...latest.cards.map(c => this.renderCard(c)));
    } else {
      this.agentCardsEl.style.display = 'none';
      this.agentCardsEl.replaceChildren();
    }

    // Single-line live agent status strip ([R100])
    this.agentStatusEl.style.display = 'flex';
    this.agentStatusEl.className = agentStatusClass.name;
    this.agentStatusEl.removeAttribute('role');

    if (latest.pending) {
      const waiting = latest.cards.some(c => c.status == 'pending' || c.status == 'applying');
      const lastTool = latest.toolsUsed[latest.toolsUsed.length - 1];
      const text = waiting
          ? 'Waiting for your confirmation\u2026'
          : lastTool ? `${lastTool.activeLabel ?? lastTool.label}\u2026` : 'Thinking\u2026';
      this.agentStatusEl.replaceChildren(
          panel('', agentDotActiveClass),
          panel('', agentStatusTextClass, text),
      );
      this.agentReplyEl.style.display = 'none';
      this.agentReplyEl.replaceChildren();
      return;
    }

    if (latest.error) {
      this.agentStatusEl.className = `${agentStatusClass.name} ${agentStatusErrorClass.name}`;
      this.agentStatusEl.setAttribute('role', 'alert');
      const retryBtn = button('', 'Retry', 'Retry this request', () => void this.retryTurn(latest), '', chatRetryBtnClass);
      retryBtn.disabled = this.chatInFlight;
      this.agentStatusEl.replaceChildren(
          panel('', chatErrorTextClass, latest.error),
          retryBtn,
      );
      this.agentReplyEl.style.display = 'none';
      this.agentReplyEl.replaceChildren();
      return;
    }

    // Done: show 1-line summary of the latest reply (or last tool action), expandable on click
    const lastTool = latest.toolsUsed[latest.toolsUsed.length - 1];
    const summaryText = firstSummaryLine(latest.answer) || lastTool?.label || 'Done';
    const textEl = panel('', agentStatusTextClass, summaryText);
    textEl.title = summaryText;
    const statusChildren: HTMLElement[] = [panel('', agentDotDoneClass), textEl];

    if (latest.answer) {
      const toggle = button('cam-agent-toggle', this.replyExpanded ? '\u25b4' : '\u25be',
          this.replyExpanded ? 'Hide assistant reply' : 'Show full assistant reply',
          () => {
            this.replyExpanded = !this.replyExpanded;
            this.renderChatPanel();
          }, '', agentToggleBtnClass);
      textEl.style.cursor = 'pointer';
      textEl.onclick = () => {
        this.replyExpanded = !this.replyExpanded;
        this.renderChatPanel();
      };
      statusChildren.push(toggle);
    }
    this.agentStatusEl.replaceChildren(...statusChildren);

    if (latest.answer && this.replyExpanded) {
      const mdDiv = panel('', chatMdClass);
      mdDiv.innerHTML = renderMarkdown(latest.answer);
      this.agentReplyEl.style.display = '';
      this.agentReplyEl.replaceChildren(mdDiv);
    } else {
      this.agentReplyEl.style.display = 'none';
      this.agentReplyEl.replaceChildren();
    }
  }
}

/** Formats a CAM `cycleTime` string ("HH:MM:SS" or "MM:SS") for op cards ("~7:05", "~1:02:05"). */
export function formatCycleTimeDisplay(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const parts = raw.trim().split(':').map(Number);
  if (parts.some(n => !Number.isFinite(n) || n < 0)) return undefined;
  let sec = 0;
  if (parts.length == 3) sec = parts[0] * 3600 + parts[1] * 60 + parts[2];
  else if (parts.length == 2) sec = parts[0] * 60 + parts[1];
  else return undefined;
  return `~${formatDuration(sec)}`;
}

function firstSummaryLine(markdown: string | undefined): string {
  if (!markdown) return '';
  for (const raw of markdown.split(/\r?\n/)) {
    const clean = raw
        .replace(/^#+\s*/, '')
        .replace(/^[-*]\s+/, '')
        .replace(/[`*_]/g, '')
        .trim();
    if (clean) return clean;
  }
  return '';
}

function cardStatusText(card: WriteCard): string {
  switch (card.status) {
    case 'applying': return 'Applying\u2026';
    case 'applied': return 'Applied';
    case 'cancelled': return 'Cancelled';
    case 'error': return `Failed: ${card.error ?? 'unknown error'}`;
    default: return '';
  }
}

/** How long matching an embedded plan's tools waits for the tool table ([R139]). */
const TOOL_TABLE_READ_TIMEOUT_MS = 4000;

/** The Electron STEP file bridge in preload.js ([C3]); absent in a plain browser. */
interface StepFileBridge extends LocalJobBridge {
  grantFile?: (file: File) => Promise<string>
  /** The plan file next to a granted STEP file ([R242]); `text: null` when it does not exist. */
  readPlan?: (stepPath: string) => Promise<{ ok: true, path: string, text: string | null } | { ok: false, error: string }>
  /** Writes a plan file with the overwrite guard ([R140], [R243]). */
  writePlan?: (path: string, text: string, expected: string) => Promise<{ ok: true, path: string, diverted: boolean } | { ok: false, error: string }>
  /** Writes the STEP file with its new model edit block, with the overwrite guard ([R252]). */
  writeStep?: (path: string, bytes: Uint8Array, expected: string) => Promise<{ ok: true, path: string, diverted: boolean } | { ok: false, error: string }>
  onFlushBeforeClose?: (handler: () => Promise<void>) => void
}

/** A plan file as read when opening a STEP file ([R242]). */
interface PlanFileSource {
  /** Where the plan is saved; undefined when it cannot be saved (plain browser). */
  path?: string
  /** Its bytes; null when the file does not exist; undefined when it could not be read. */
  bytes?: Uint8Array | null
  /** The plan file's Dropbox rev ([R176]). */
  rev?: string
  /** contentHash of the file as read (`''` = no file); undefined = unknown ([R243]). */
  known?: string
}

/** A plan loaded from a plan file or a legacy CAM block, before tool matching ([R139]). */
interface LoadedPlan {
  plan: MachiningPlan
  activeSetupName?: string
  tools: ModelTool[]
  rematch?: { remapped: number, review: import('../../cam/planRefs').ReviewItem[] }
}

/** How long opening a STEP file waits for its plan file ([R242]). */
const PLAN_FILE_READ_TIMEOUT_MS = 5000;

function readTimeout(): { signal?: AbortSignal, done: () => void, timedOut: Promise<never> } {
  const abort = typeof AbortController != 'undefined' ? new AbortController() : undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      abort?.abort();
      reject(new Error('timed out'));
    }, PLAN_FILE_READ_TIMEOUT_MS);
  });
  timedOut.catch(() => undefined);
  return {signal: abort?.signal, done: () => clearTimeout(timer), timedOut};
}

/** The plan file next to a local STEP file, through Electron ([R242]). */
async function readLocalPlanFile(stepPath: string): Promise<PlanFileSource> {
  const path = planFilePath(stepPath);
  const bridge = getStepFileBridge();
  if (!bridge?.readPlan) return {path};
  const t = readTimeout();
  try {
    const res = await Promise.race([bridge.readPlan(stepPath), t.timedOut]);
    if (!res.ok) return {path};
    const bytes = res.text == null ? null : utf8Encode(res.text);
    return {path: res.path || path, bytes, known: bytes ? contentHash(bytes) : ''};
  } catch {
    return {path};
  } finally {
    t.done();
  }
}

/** A `.touchnc` picked or dropped with the STEP file in a plain browser ([R242]): read only. */
async function readCompanionPlan(file: File): Promise<PlanFileSource> {
  try {
    return {bytes: await readFileBytes(Promise.resolve(file))};
  } catch {
    return {};
  }
}

/** The plan file next to an SD STEP file ([R242]). */
async function readSdPlanFile(stepPath: string): Promise<PlanFileSource> {
  const path = planFilePath(stepPath);
  const t = readTimeout();
  try {
    const bytes = await Promise.race([readSdFile(path, t.signal), t.timedOut]);
    return {path, bytes: bytes ?? null, known: bytes ? contentHash(bytes) : ''};
  } catch {
    return {path};
  } finally {
    t.done();
  }
}

/** The plan file next to a Dropbox STEP file, with its rev ([R176], [R242]). */
async function readDropboxPlanFile(stepPath: string): Promise<PlanFileSource> {
  const path = planFilePath(stepPath);
  const t = readTimeout();
  try {
    const meta = await Promise.race([dropbox.getMetadata(path, t.signal), t.timedOut]);
    if (!meta || meta.isDir) return {path, bytes: null, known: ''};
    const d = await Promise.race([dropbox.download(path, t.signal), t.timedOut]);
    return {path: d.path || path, bytes: d.bytes, rev: d.rev, known: contentHash(d.bytes)};
  } catch {
    return {path};
  } finally {
    t.done();
  }
}

function getStepFileBridge(): StepFileBridge | undefined {
  const g = typeof window != 'undefined' ? (window as any).touchncCam : undefined;
  return g && typeof g == 'object' ? g as StepFileBridge : undefined;
}

/** Where a loaded file's plan is saved ([R140], [R141], [R144], [R176]). */
function planFileTargetFor(source: StepSource, planPath?: string, rev?: string): PlanFileTarget {
  if (source == 'sd' && planPath) return {kind: 'sd', path: planPath};
  if (source == 'dropbox' && planPath) return {kind: 'dropbox', path: planPath, ...(rev ? {rev} : {})};
  if (source == 'local' && planPath && getStepFileBridge()?.writePlan) return {kind: 'local', path: planPath};
  return {kind: 'none'};
}

/** The machine states in which the SD card may be written ([R141]): never while a job streams. */
const CONTROLLER_WRITABLE_STATES = ['Idle', 'Alarm', 'Sleep'];

const stepPlanFileIo: PlanFileIo = {
  writeLocal: async (path, bytes, expected) => {
    const bridge = getStepFileBridge();
    if (!bridge?.writePlan) return {ok: false, error: 'not available'};
    return bridge.writePlan(path, utf8Decode(bytes), expected);
  },
  readSd: (path, signal) => readSdFile(path, signal),
  writeSd: (path, bytes, signal) => replaceSdFile(path, bytes, signal),
  controllerWritable: () => CONTROLLER_WRITABLE_STATES.includes(currentState.name),
  onControllerState: listener => {
    const l = () => listener();
    statusReportChannel.register(l, 'cam-plan-file');
    return () => statusReportChannel.unregister(l);
  },
  writeDropbox: (path, bytes, rev, signal) => dropbox.upload(path, bytes, rev, signal),
  warn: text => messages.warning(text),
  error: text => messages.error(text),
};

/** Where a loaded STEP file's model edit block is saved ([R252]): the file itself, by its source. */
function stepFileTargetFor(source: StepSource, sourcePath?: string, rev?: string): PlanFileTarget {
  if (source == 'sd' && sourcePath) return {kind: 'sd', path: sourcePath};
  if (source == 'dropbox' && sourcePath) return {kind: 'dropbox', path: sourcePath, ...(rev ? {rev} : {})};
  if (source == 'local' && sourcePath && getStepFileBridge()?.writeStep) return {kind: 'local', path: sourcePath};
  return {kind: 'none'};
}

/** The STEP file saver's I/O: as the plan file's, but writing the STEP file through Electron ([R252]). */
const stepEditsFileIo: PlanFileIo = {
  ...stepPlanFileIo,
  writeLocal: async (path, bytes, expected) => {
    const bridge = getStepFileBridge();
    if (!bridge?.writeStep) return {ok: false, error: 'not available'};
    return bridge.writeStep(path, bytes, expected);
  },
};

/** How long a restored Dropbox session waits for Dropbox before using its cached copy ([R177]). */
const DROPBOX_RESTORE_TIMEOUT_MS = 5000;

/**
 * The Dropbox file's current bytes and rev when it changed since `rev` was cached; undefined when
 * it did not change, is gone, or Dropbox cannot be reached (the cached copy is used).
 */
async function freshDropboxCopy(path: string, rev?: string): Promise<{ bytes: Uint8Array, rev: string } | undefined> {
  if (!dropbox.connected()) return undefined;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), DROPBOX_RESTORE_TIMEOUT_MS);
  try {
    const meta = await dropbox.getMetadata(path, abort.signal);
    if (!meta || meta.isDir || (rev && meta.rev == rev)) return undefined;
    const d = await dropbox.download(path, abort.signal);
    return {bytes: d.bytes, rev: d.rev};
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

const OPEN_SD_TITLE = 'Browse STEP files on the FluidNC SD card';

/** The tool table as camEmbed.ts sees it. */
const stepToolTable: ToolTableView = {
  isEmpty: n => isToolSlotEmpty(n),
  name: n => toolDisplayName(n),
  params: n => effectiveToolParams(n),
  isMeasured: n => isToolSlotMeasured(n),
};

/** Distinct unmatched model tools in `setupName` (optionally restricted to supported ops). */
function uniqueMissingTools(plan: MachiningPlan, setupName: string | undefined, supportedOnly: boolean): PlanTool[] {
  const seen = new Set<string>();
  const out: PlanTool[] = [];
  for (const op of plan.operations) {
    if (setupName != undefined && op.setup != setupName) continue;
    if (supportedOnly && !SUPPORTED_GENERATE_TYPES.has(op.type)) continue;
    if (!op.tool.missing) continue;
    const key = op.tool.modelNumber != undefined ? `m:${op.tool.modelNumber}` : `d:${op.tool.description.toLowerCase()}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(op.tool);
    }
  }
  return out;
}

/** Whether live global tool-table bindings changed between two plans ([R268]). */
function toolBindingsChanged(a: MachiningPlan, b: MachiningPlan): boolean {
  if (a.operations.length != b.operations.length) return true;
  for (let i = 0; i < a.operations.length; i++) {
    const ta = a.operations[i].tool;
    const tb = b.operations[i].tool;
    if (ta.number !== tb.number || ta.missing !== tb.missing || ta.matchStatus !== tb.matchStatus
        || ta.boundName !== tb.boundName || ta.holderId !== tb.holderId || ta.stickoutMm !== tb.stickoutMm) {
      return true;
    }
    if (JSON.stringify(ta.matchDiffs ?? null) != JSON.stringify(tb.matchDiffs ?? null)) return true;
    if (JSON.stringify(ta.boundParams ?? null) != JSON.stringify(tb.boundParams ?? null)) return true;
  }
  return false;
}

function readFileBytes(fileOrPromise: File | Promise<File>): Promise<Uint8Array> {
  if (fileOrPromise instanceof Promise) return fileOrPromise.then(f => readFileBytes(f));
  const file = fileOrPromise;
  if (typeof file.arrayBuffer == 'function') {
    return file.arrayBuffer().then(buf => new Uint8Array(buf));
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read file'));
    reader.readAsArrayBuffer(file);
  });
}

/** Op card value for load-based feed optimization ([R172], [U68]), e.g. `P75 50–100%` or `30 W 50–150%`. */
export function feedOptText(op: PlanOperation): string {
  const target = op.feedOptTargetW != undefined ? `${Math.round(op.feedOptTargetW)} W` : op.feedOptTarget == 'median' ? 'Median' : 'P75';
  return `${target} ${Math.round(op.feedOptMinPercent ?? 50)}\u2013${Math.round(op.feedOptMaxPercent ?? 100)}%`;
}

function kvRow(label: string, value: string): HTMLElement {
  return panel('', kvRowClass, [
    panel('', kvLabelClass, label),
    panel('', kvValueClass, value),
  ]);
}

const EDGES_ICON = '<path d="M12 3 L20 7.5 V16.5 L12 21 L4 16.5 V7.5 Z M4 7.5 L12 12 L20 7.5 M12 12 V21"/>';

// ---- Styles

const rootClass = cssClass("stepPreview3d", css`
  position: relative;
  width: 100%;
  height: 100%;
  overflow: hidden;
`)

const dragOverClass = cssClass("stepDragOver", css`
  outline: 2px dashed #2f74d0;
  outline-offset: -4px;
`)

const holderClass = cssClass("stepPreviewHolder", css`
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
`)

const infoOverlayClass = cssClass("stepPreviewInfo", css`
  position: absolute;
  top: 8px;
  left: 8px;
  z-index: 2;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  padding: 4px 8px;
  border-radius: 5px;
  background: color-mix(in srgb, var(--viewer-bg) 80%, transparent);
  pointer-events: none;
  user-select: none;
  max-width: calc(100% - 260px);
`)

const titleClass = cssClass("stepPreviewTitle", css`
  font-size: 1.9rem;
  font-weight: 600;
  color: var(--text);
  line-height: 1.2;
`)

const hoverLabelClass = cssClass("stepHoverLabel", css`
  position: absolute;
  left: 8px;
  bottom: 8px;
  z-index: 2;
  padding: 3px 8px;
  border-radius: 4px;
  background: color-mix(in srgb, var(--viewer-bg) 82%, transparent);
  border: 1px solid var(--border);
  color: var(--text);
  font-size: 1.35rem;
  font-variant-numeric: tabular-nums;
  pointer-events: none;
  user-select: none;
`)

const alertClass = cssClass("stepPreviewAlert", css`
  margin-top: 3px;
  padding: 3px 8px;
  border-radius: 4px;
  font-size: 1.45rem;
  font-weight: 600;
  line-height: 1.25;
  background: rgba(224, 62, 62, 0.18);
  border: 1px solid #e03e3e;
  color: var(--msg-error);
`)

const emptyClass = cssClass("stepEmpty", css`
  position: absolute;
  inset: 0;
  z-index: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 24px;
  text-align: center;
  pointer-events: none;
  user-select: none;
`)

const emptyTitleClass = cssClass("stepEmptyTitle", css`
  font-size: 2.1rem;
  font-weight: 600;
  color: var(--text);
`)

const emptyHintClass = cssClass("stepEmptyHint", css`
  font-size: 1.55rem;
  color: var(--muted);
  max-width: 340px;
`)

const loadingClass = cssClass("stepLoading", css`
  position: absolute;
  inset: 0;
  z-index: 3;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 1.9rem;
  font-weight: 600;
  color: var(--text);
  background: color-mix(in srgb, var(--viewer-bg) 78%, transparent);
`)

const toolbarClass = cssClass("stepPreviewToolbar", css`
  position: absolute;
  top: 8px;
  right: 8px;
  z-index: 2;
  display: flex;
  gap: 5px;
`)

const toolBtnClass = cssClass("stepPreviewBtn", css`
  width: 38px;
  height: 38px;
  min-width: 38px;
  padding: 0;
  display: flex;
  align-items: center;
  justify-content: center;
`)

const setupClass = cssClass("stepSetup", css`
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: auto minmax(0, 1fr) auto;
  gap: 6px;
  min-width: 0;
  min-height: 0;
  height: 100%;
`)

const fileBarClass = cssClass("camFileBar", css`
  display: flex;
  align-items: stretch;
  gap: 10px;
`)

cssClass("camFileBar .btn", css`
  width: 170px;
  height: 48px;
  font-size: 2rem;
`)

const openPrimaryBtnClass = cssClass("stepOpenPrimary", css`
  height: 38px;
  font-size: 1.65rem;
  font-weight: 600;
  background-color: #2f74d0;
  color: white;
  padding: 0 8px;
`)

const openActionBtnClass = cssClass("stepOpenAction", css`
  height: 38px;
  font-size: 1.65rem;
  padding: 0 8px;
`)

const simulateBtnClass = cssClass("camSimulateBtn", css`
  font-weight: 600;
  padding: 0 8px;
`)

const verifyBtnClass = cssClass("camVerifyBtn", css`
  font-weight: 600;
  padding: 0 8px;
`)

const generateBtnClass = cssClass("camGenerateBtn", css`
  font-weight: 600;
  background-color: #2f74d0;
  color: white;
  padding: 0 8px;
`)

const fileBarRightClass = cssClass("camFileBarRight", css`
  margin-left: auto;
  display: flex;
  align-items: stretch;
  gap: 10px;
`)

cssClass("camFileBar .camSimulateBtn", css`
  width: 135px;
`)

cssClass("camFileBar .camVerifyBtn", css`
  width: 125px;
`)

cssClass("camFileBar .camGenerateBtn", css`
  width: 225px;
`)


/** One tab per setup then Inspect ([R192]). */
const subTabsClass = cssClass("camSubTabs", css`
  display: flex;
  gap: 6px;
  min-width: 0;
`)

/** The setup tabs scroll sideways when they do not fit ([R192]). */
const setupTabsClass = cssClass("camSetupTabs", css`
  position: relative;
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  gap: 6px;
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: none;
`)

cssClass("camSubTabs > .camSubTabBtn", css`
  flex: 0 0 auto;
`)

const subTabBtnClass = cssClass("camSubTabBtn", css`
  flex: 1 0 auto;
  width: auto;
  min-width: 72px;
  height: 34px;
  font-size: 1.6rem;
  font-weight: 600;
  padding: 0 8px;
  white-space: nowrap;
`)

const inspectPaneClass = cssClass("camInspectPane", css`
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr) auto;
  gap: 6px;
  min-width: 0;
  min-height: 0;
  height: 100%;
`)

const detailsClass = cssClass("stepDetails", css`
  display: flex;
  flex-direction: column;
  gap: 6px;
  overflow-y: auto;
  min-height: 0;
`)

const cardClass = cssClass("stepCard", css`
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 6px 10px;
  background: var(--card-bg);
  border: 1px solid var(--card-border);
  border-radius: 5px;
`)

const cardHeaderRowClass = cssClass("stepCardHeaderRow", css`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
`)

const cardHeaderClass = cssClass("stepCardHeader", css`
  font-size: 1.5rem;
  font-weight: 700;
  color: var(--text);
  text-align: left;
  white-space: nowrap;
  margin-bottom: 1px;
`)

const measureSubheaderClass = cssClass("stepMeasureSubheader", css`
  font-size: 1.35rem;
  font-weight: 700;
  color: var(--text);
  text-align: left;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  margin-top: 4px;
  padding-top: 3px;
  border-top: 1px solid var(--border);
`)

const kvRowClass = cssClass("stepKvRow", css`
  display: grid;
  grid-template-columns: 82px minmax(0, 1fr);
  gap: 6px;
  align-items: baseline;
  font-size: 1.4rem;
  line-height: 1.22;
`)

const kvLabelClass = cssClass("stepKvLabel", css`
  color: var(--muted);
  text-align: left;
  white-space: nowrap;
`)

const kvValueClass = cssClass("stepKvValue", css`
  color: var(--text);
  text-align: right;
  font-variant-numeric: tabular-nums;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
`)

const hintTextClass = cssClass("stepHintText", css`
  font-size: 1.4rem;
  color: var(--muted);
  text-align: left;
  line-height: 1.3;
`)

// Inspect cards are read from a distance in the shop ([P9]): larger values, wrapping instead of clipping.
cssClass("stepDetails .stepKvRow", css`
  grid-template-columns: 96px minmax(0, 1fr);
  font-size: 1.65rem;
  line-height: 1.25;
`)

cssClass("stepDetails .stepKvValue", css`
  font-size: 2rem;
  font-weight: 600;
  white-space: normal;
  overflow-wrap: anywhere;
`)

cssClass("stepDetails .stepMeasureSubheader", css`
  font-size: 1.65rem;
`)

const miniBtnClass = cssClass("stepMiniBtn", css`
  width: 28px;
  min-width: 28px;
  height: 24px;
  flex-shrink: 0;
  padding: 0;
  font-size: 1.65rem;
  line-height: 1;
`)

const editsBadgeClass = cssClass("stepEditsBadge", css`
  display: inline-block;
  margin-left: 8px;
  padding: 1px 8px;
  border-radius: 10px;
  font-size: 0.8em;
  background: var(--accent, #2196f3);
  color: #fff;
  vertical-align: middle;
`);

const editRowClass = cssClass("stepEditRow", css`
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 2px 0;
`);

const editRowLabelClass = cssClass("stepEditRowLabel", css`
  flex: 1;
  text-align: left;
  background: transparent;
  border: none;
  color: inherit;
  padding: 4px 2px;
  cursor: pointer;
  font: inherit;
`);

const partRowClass = cssClass("stepPartRow", css`
  display: grid;
  grid-template-columns: 14px minmax(0, 1fr) auto;
  align-items: center;
  gap: 7px;
  font-size: 1.4rem;
`)

const swatchClass = cssClass("stepPartSwatch", css`
  width: 12px;
  height: 12px;
  border-radius: 3px;
  background: #9eb2c4;
  border: 1px solid var(--border);
`)

const partNameClass = cssClass("stepPartName", css`
  color: var(--text);
  text-align: left;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
`)

const partToggleBtnClass = cssClass("stepPartToggle", css`
  width: auto;
  min-width: 64px;
  height: 26px;
  padding: 0 8px;
  font-size: 1.35rem;
`)

const displayRowClass = cssClass("stepDisplayRow", css`
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
  padding-top: 4px;
  border-top: 1px solid var(--row-sep);
`)

const displayToggleBtnClass = cssClass("stepDisplayBtn", css`
  height: 34px;
  font-size: 1.6rem;
`)

// ---- Assistant dock styles

const planContentClass = cssClass("camPlanContent", css`
  flex: none;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
`)

const assistantDockClass = cssClass("camAssistantDock", css`
  flex-shrink: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding-top: 6px;
  border-top: 1px solid var(--row-sep);
`)

const noKeyBarClass = cssClass("camNoKeyBar", css`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 8px;
  background: var(--card-bg);
  border: 1px solid var(--card-border);
  border-radius: 5px;
`)

const noKeyTextClass = cssClass("camNoKeyText", css`
  font-size: 1.35rem;
  color: var(--muted);
  text-align: left;
`)

const chatActiveClass = cssClass("camChatActive", css`
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 5px;
`)

const agentCardsClass = cssClass("camAgentCards", css`
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
`)

const agentStatusClass = cssClass("camAgentStatus", css`
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  min-height: 26px;
  padding: 3px 8px;
  border-radius: 5px;
  background: var(--card-bg);
  border: 1px solid var(--card-border);
`)

const agentStatusErrorClass = cssClass("camAgentStatusError", css`
  background: rgba(224, 62, 62, 0.16);
  border-color: #e03e3e;
`)

const agentDotActiveClass = cssClass("camAgentDotActive", css`
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #38bdf8;
  flex-shrink: 0;
`)

const agentDotDoneClass = cssClass("camAgentDotDone", css`
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #22c55e;
  flex-shrink: 0;
`)

const agentStatusTextClass = cssClass("camAgentStatusText", css`
  flex: 1;
  min-width: 0;
  font-size: 1.3rem;
  color: var(--text);
  text-align: left;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`)

const agentToggleBtnClass = cssClass("camAgentToggleBtn", css`
  width: 24px;
  min-width: 24px;
  height: 22px;
  padding: 0;
  font-size: 1.3rem;
  flex-shrink: 0;
`)

const agentReplyClass = cssClass("camAgentReply", css`
  max-height: 150px;
  overflow-y: auto;
  padding: 6px 8px;
  border-radius: 5px;
  background: var(--viewer-bg);
  border: 1px solid var(--border);
  color: var(--text);
  font-size: 1.35rem;
  line-height: 1.35;
  text-align: left;
  word-break: break-word;
`)

const selectionBarClass = cssClass("camSelectionBar", css`
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 8px;
  background: var(--card-bg);
  border: 1px solid var(--card-border);
  border-radius: 5px;
`)

const selectionBarTextClass = cssClass("camSelectionBarText", css`
  flex: 1;
  min-width: 0;
  font-size: 1.35rem;
  color: var(--text);
  text-align: left;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
`)

const selectionBarBtnClass = cssClass("camSelectionBarBtn", css`
  width: auto;
  height: 24px;
  padding: 0 8px;
  font-size: 1.3rem;
  flex-shrink: 0;
`)

const chatMdClass = cssClass("camMd", css`
  display: flex;
  flex-direction: column;
  gap: 5px;
`)

cssClass("camMd p", css`
  margin: 0;
`)

cssClass("camMd ul, .camMd ol", css`
  margin: 0;
  padding-left: 18px;
`)

cssClass("camMd code", css`
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.92em;
  padding: 1px 4px;
  border-radius: 3px;
  background: var(--card-bg);
`)

cssClass("camMd pre", css`
  margin: 0;
  padding: 6px 8px;
  border-radius: 4px;
  background: var(--card-bg);
  overflow-x: auto;
`)

cssClass("camMd pre code", css`
  padding: 0;
  background: transparent;
`)

cssClass("camMd table", css`
  border-collapse: collapse;
  font-size: 0.92em;
  width: 100%;
`)

cssClass("camMd th, .camMd td", css`
  border: 1px solid var(--border);
  padding: 3px 6px;
  text-align: left;
`)

cssClass("camMd a", css`
  color: #5ba4f5;
`)

const chatErrorTextClass = cssClass("camChatErrorText", css`
  flex: 1;
  text-align: left;
  word-break: break-word;
`)

const chatRetryBtnClass = cssClass("camChatRetryBtn", css`
  width: auto;
  height: 28px;
  padding: 0 10px;
  font-size: 1.35rem;
  flex-shrink: 0;
`)

const composerClass = cssClass("camComposer", css`
  flex-shrink: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto auto;
  gap: 6px;
  align-items: stretch;
`)

const chatInputClass = cssClass("camChatInput", css`
  resize: none;
  padding: 6px 8px;
  border-radius: 5px;
  border: 1px solid var(--border);
  background: var(--viewer-bg);
  color: var(--text);
  font-family: inherit;
  font-size: 1.45rem;
  line-height: 1.25;
  min-height: 54px;
`)

const chatInputListeningClass = cssClass("camChatInputListening", css`
  border-color: #ef4444;
`)

const chatMicBtnClass = cssClass("camChatMicBtn", css`
  width: 44px;
  height: auto;
  min-height: 0;
  padding: 0;
  display: flex;
  align-items: center;
  justify-content: center;
`)

const chatMicActiveClass = cssClass("camChatMicActive", css`
  background-color: #b91c1c;
  background-image: linear-gradient(to top, #ef4444 var(--mic-level, 0%), transparent var(--mic-level, 0%));
  color: white;
  border-color: #f87171;
`)

const composerActionsClass = cssClass("camComposerActions", css`
  display: grid;
  grid-template-rows: 1.2fr 1fr;
  gap: 4px;
  min-height: 0;
`)

const chatSendBtnClass = cssClass("camChatSendBtn", css`
  width: 68px;
  height: auto;
  min-height: 0;
  padding: 0 8px;
  font-size: 1.45rem;
  font-weight: 600;
  background-color: #2f74d0;
  color: white;
`)

const chatClearBtnClass = cssClass("camChatClearBtn", css`
  width: 68px;
  height: auto;
  min-height: 0;
  padding: 0 6px;
  font-size: 1.3rem;
`)

const writeCardClass = cssClass("camWriteCard", css`
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 7px 10px;
  border-radius: 6px;
  background: var(--card-bg);
  border: 1px solid #f59e0b;
`)

const writeCardTextClass = cssClass("camWriteCardText", css`
  font-size: 1.45rem;
  font-weight: 600;
  color: var(--text);
  text-align: left;
`)

const writeCardActionsClass = cssClass("camWriteCardActions", css`
  display: flex;
  gap: 6px;
`)

const writeCardBtnClass = cssClass("camWriteCardBtn", css`
  width: auto;
  height: 30px;
  padding: 0 14px;
  font-size: 1.4rem;
`)

const writeCardApplyClass = cssClass("camWriteCardApply", css`
  width: auto;
  height: 30px;
  padding: 0 14px;
  font-size: 1.4rem;
  font-weight: 600;
  background-color: #2f74d0;
  color: white;
`)

const writeCardStatusClass = cssClass("camWriteCardStatus", css`
  font-size: 1.3rem;
  color: var(--muted);
  text-align: left;
`)

const writeCardErrorClass = cssClass("camWriteCardError", css`
  font-size: 1.3rem;
  color: var(--msg-error);
  text-align: left;
`)

// ---- Machining plan styles

/** The setup tab: header then operation cards, scrolling together ([R192]). */
const planPaneClass = cssClass("camPlanPane", css`
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  min-height: 0;
  height: 100%;
  overflow-y: auto;
`)

const planListClass = cssClass("camPlanList", css`
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
`)

const planFooterClass = cssClass("camPlanFooter", css`
  flex-shrink: 0;
  display: grid;
  grid-template-columns: 1fr;
  gap: 6px;
  padding-top: 4px;
  border-top: 1px solid var(--row-sep);
`)

const planFooterTwoClass = cssClass("camPlanFooterTwo", css`
  flex-shrink: 0;
  display: grid;
  grid-template-columns: 1.4fr 1fr;
  gap: 6px;
  padding-top: 4px;
  border-top: 1px solid var(--row-sep);
`)

const planStatusErrorClass = cssClass("camPlanStatusError", css`
  flex-shrink: 0;
  padding: 6px 8px;
  border-radius: 5px;
  font-size: 1.3rem;
  color: #fecaca;
  background: rgba(185, 28, 28, 0.25);
  border: 1px solid rgba(239, 68, 68, 0.55);
`)

const planStatusInfoClass = cssClass("camPlanStatusInfo", css`
  flex-shrink: 0;
  padding: 6px 8px;
  border-radius: 5px;
  font-size: 1.3rem;
  color: #bbf7d0;
  background: rgba(21, 128, 61, 0.2);
  border: 1px solid rgba(34, 197, 94, 0.45);
`)

const VERDICT_LABELS: Record<DeviationVerdict, string> = {
  pass: 'Pass', leftover: 'Leftover', gouge: 'Gouge', unchecked: 'Unchecked',
};

const verifyBadgeClasses: Record<DeviationVerdict | 'unverified', ReturnType<typeof cssClass>> = {
  pass: cssClass("camVerifyPass", css`
    padding: 2px 9px;
    border-radius: 10px;
    border: none;
    font-family: inherit;
    font-size: 1.15rem;
    line-height: 1.3;
    font-weight: 700;
    cursor: pointer;
    white-space: nowrap;
    flex-shrink: 0;
    color: #052e16;
    background: #22c55e;
  `),
  leftover: cssClass("camVerifyLeftover", css`
    padding: 2px 9px;
    border-radius: 10px;
    border: none;
    font-family: inherit;
    font-size: 1.15rem;
    line-height: 1.3;
    font-weight: 700;
    cursor: pointer;
    white-space: nowrap;
    flex-shrink: 0;
    color: #451a03;
    background: #f59e0b;
  `),
  gouge: cssClass("camVerifyGouge", css`
    padding: 2px 9px;
    border-radius: 10px;
    border: none;
    font-family: inherit;
    font-size: 1.15rem;
    line-height: 1.3;
    font-weight: 700;
    cursor: pointer;
    white-space: nowrap;
    flex-shrink: 0;
    color: #ffffff;
    background: #dc2626;
  `),
  unchecked: cssClass("camVerifyUnchecked", css`
    padding: 2px 9px;
    border-radius: 10px;
    border: none;
    font-family: inherit;
    font-size: 1.15rem;
    line-height: 1.3;
    font-weight: 700;
    cursor: pointer;
    white-space: nowrap;
    flex-shrink: 0;
    color: #e5e7eb;
    background: #6b7280;
  `),
  unverified: cssClass("camVerifyUnverified", css`
    padding: 2px 9px;
    border-radius: 10px;
    border: 1px solid var(--card-border);
    font-family: inherit;
    font-size: 1.15rem;
    line-height: 1.3;
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
    flex-shrink: 0;
    color: var(--muted);
    background: transparent;
  `),
};

const verifyDialogClass = cssClass("camVerifyDialog", css`
  width: min(560px, 92vw);
`)

cssClass("camVerifyDialog .title", css`
  font-size: 2.1rem;
`)

const verifyDialogBodyClass = cssClass("camVerifyDialogBody", css`
  display: flex;
  flex-direction: column;
  gap: 10px;
  font-size: 1.35rem;
`)

const verifyDialogHeadClass = cssClass("camVerifyDialogHead", css`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
`)

const verifyDialogReasonClass = cssClass("camVerifyDialogReason", css`
  color: var(--fg);
  font-weight: 600;
`)

const verifyDialogGridClass = cssClass("camVerifyDialogGrid", css`
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 4px 12px;
  font-variant-numeric: tabular-nums;
`)

const verifyDialogValueClass = cssClass("camVerifyDialogValue", css`
  color: var(--fg);
  word-break: break-word;
`)

const verifyDialogSubheadClass = cssClass("camVerifyDialogSubhead", css`
  margin-top: 4px;
  font-size: 1.2rem;
  font-weight: 700;
  color: var(--muted);
  text-transform: uppercase;
  letter-spacing: 0.03em;
`)

const verifyDialogLineClass = cssClass("camVerifyDialogLine", css`
  color: var(--fg);
  font-size: 1.25rem;
  font-variant-numeric: tabular-nums;
`)





const planOpClass = cssClass("camPlanOpCard", css`
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 6px 10px;
  border-radius: 5px;
  background: var(--card-bg);
  border: 1px solid var(--card-border);
  cursor: pointer;
  text-align: left;
`)

const planOpSelectedClass = cssClass("camPlanOpSelected", css`
  border-color: #38bdf8;
  box-shadow: inset 3px 0 0 #38bdf8;
`)

const planOpHeadClass = cssClass("camPlanOpHead", css`
  display: flex;
  align-items: center;
  gap: 8px;
`)

const planOpNumClass = cssClass("camPlanOpNum", css`
  min-width: 22px;
  height: 22px;
  border-radius: 11px;
  background: var(--btn-bg);
  color: var(--text);
  font-size: 1.25rem;
  font-weight: 700;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
`)

const planOpNameClass = cssClass("camPlanOpName", css`
  flex: 1;
  min-width: 0;
  font-size: 1.5rem;
  font-weight: 700;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
`)

const planOpTableClass = cssClass("camPlanOpTable", css`
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr) max-content minmax(0, 1fr);
  column-gap: 10px;
  row-gap: 1px;
  align-items: baseline;
  font-size: 1.3rem;
  line-height: 1.3;
  font-variant-numeric: tabular-nums;
`)

const planOpLabelClass = cssClass("camPlanOpLabel", css`
  color: var(--muted);
`)

const planOpValueClass = cssClass("camPlanOpValue", css`
  color: var(--text);
  overflow-wrap: anywhere;
`)

const planOpWideClass = cssClass("camPlanOpWide", css`
  grid-column: 2 / -1;
`)

const planOpToolClass = cssClass("camPlanOpTool", css`
  color: var(--text);
  overflow-wrap: anywhere;
`)

const planOpToolPartialClass = cssClass("camPlanOpToolPartial", css`
  color: #f59e0b;
  overflow-wrap: anywhere;
`)

const planOpToolMissingClass = cssClass("camPlanOpToolMissing", css`
  color: #f87171;
  font-weight: 600;
  overflow-wrap: anywhere;
`)

const missingToolsBarClass = cssClass("camMissingToolsBar", css`
  flex-shrink: 0;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  border-radius: 5px;
  background: rgba(185, 28, 28, 0.2);
  border: 1px solid rgba(239, 68, 68, 0.5);
`)

const missingToolsTextClass = cssClass("camMissingToolsText", css`
  font-size: 1.3rem;
  color: #fecaca;
  text-align: left;
  flex: 1 1 auto;
`)

const missingToolsActionsClass = cssClass("camMissingToolsActions", css`
  display: flex;
  gap: 6px;
  flex-shrink: 0;
`)

const toolMatchBodyClass = cssClass("camToolMatchBody", css`
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 340px;
  max-width: 560px;
  text-align: left;
`)

const toolMatchWarnRowClass = cssClass("camToolMatchWarnRow", css`
  padding: 6px 8px;
  border-radius: 5px;
  background: rgba(245, 158, 11, 0.14);
  border: 1px solid rgba(245, 158, 11, 0.45);
  color: #fde68a;
  font-size: 1.35rem;
`)

const toolMatchMissingRowClass = cssClass("camToolMatchMissingRow", css`
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 5px;
  background: rgba(185, 28, 28, 0.18);
  border: 1px solid rgba(239, 68, 68, 0.45);
`)

const toolMatchRowTextClass = cssClass("camToolMatchRowText", css`
  font-size: 1.35rem;
  color: #fecaca;
`)

const toolMatchActionsClass = cssClass("camToolMatchActions", css`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
`)

const toolMatchReplaceBtnClass = cssClass("camToolMatchReplaceBtn", css`
  width: auto;
  height: 30px;
  padding: 0 12px;
  font-size: 1.3rem;
  font-weight: 600;
  background-color: #2c6e49;
  color: white;
  white-space: nowrap;
  flex-shrink: 0;
`)

const toolMatchCreateBtnClass = cssClass("camToolMatchCreateBtn", css`
  width: auto;
  height: 30px;
  padding: 0 12px;
  font-size: 1.3rem;
  font-weight: 600;
  background-color: #2f74d0;
  color: white;
  white-space: nowrap;
  flex-shrink: 0;
`)

const toolMatchFullBadgeClass = cssClass("camToolMatchFullBadge", css`
  font-size: 1.25rem;
  color: var(--muted);
  flex-shrink: 0;
`)

/** A target lost when the model changed ([R246]). */
const planOpReviewClass = cssClass("camPlanOpReviewText", css`
  color: var(--msg-warning);
  overflow-wrap: anywhere;
`)

const planOpReviewBadgeClass = cssClass("camPlanOpReviewBadge", css`
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 1.2rem;
  font-weight: 600;
  color: var(--msg-warning);
  border: 1px solid var(--msg-warning);
`)

const setupReviewClass = cssClass("camSetupReview", css`
  font-size: 1.3rem;
  white-space: pre-line;
  color: var(--msg-warning);
`)

const setupPaneClass = cssClass("camSetupPane", css`
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
`)

/** The setup tab's header card ([R192]); it scrolls with the operation cards below it. */
const setupHeaderClass = cssClass("camSetupHeader", css`
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
`)

cssClass("camSetupHeader .camGenerateBtn", css`
  flex-shrink: 0;
  height: 38px;
  font-size: 1.55rem;
`)

const setupHeaderActionsClass = cssClass("camSetupHeaderActions", css`
  display: grid;
  grid-template-columns: auto auto minmax(0, 1fr);
  gap: 6px;
  flex-shrink: 0;
`)

const workholdingBtnClass = cssClass("camWorkholdingBtn", css`
  height: 38px;
  padding: 0 10px;
  font-size: 1.45rem;
  font-weight: 600;
  white-space: nowrap;
`)

const setupGroupStackClass = cssClass("camSetupGroupStack", css`
  display: flex;
  flex-direction: column;
  gap: 10px;
`)

const setupActionsRowClass = cssClass("camSetupActions", css`
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
`)

const setupActionPillBtnClass = cssClass("camSetupActionPillBtn", css`
  height: 38px;
  padding: 0 12px;
  border: none;
  border-radius: 9px;
  background: var(--card-bg);
  color: var(--text);
  font-size: 1.4rem;
  font-weight: 600;
  cursor: pointer;
  touch-action: manipulation;
`)

cssClass("camSetupActionPillBtn:hover:not(:disabled)", css`
  background: var(--menu-hover);
`)

cssClass("camSetupActionPillBtn:disabled", css`
  opacity: 0.4;
  cursor: not-allowed;
`)

const setupActionDangerBtnClass = cssClass("camSetupActionDangerBtn", css`
  height: 38px;
  padding: 0 12px;
  border: none;
  border-radius: 9px;
  background: var(--card-bg);
  color: var(--msg-error);
  font-size: 1.4rem;
  font-weight: 600;
  cursor: pointer;
  touch-action: manipulation;
`)

cssClass("camSetupActionDangerBtn:hover:not(:disabled)", css`
  background: var(--menu-hover);
`)

cssClass("camSetupActionDangerBtn:disabled", css`
  opacity: 0.4;
  cursor: not-allowed;
`)

const setupHoldingStripClass = cssClass("camSetupHoldingStrip", css`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 8px 8px 12px;
  border-radius: 10px;
  background: var(--card-bg);
  min-width: 0;
`)

const setupHoldingTextClass = cssClass("camSetupHoldingText", css`
  flex: 1;
  min-width: 0;
  font-size: 1.4rem;
  font-weight: 500;
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  text-align: left;
`)

const setupHoldingEditBtnClass = cssClass("camSetupHoldingEditBtn", css`
  height: 34px;
  padding: 0 12px;
  border: none;
  border-radius: 8px;
  background: var(--card-header);
  color: var(--text);
  font-size: 1.35rem;
  font-weight: 600;
  flex-shrink: 0;
  cursor: pointer;
  touch-action: manipulation;
`)

cssClass("camSetupHoldingEditBtn:hover", css`
  background: var(--menu-hover);
`)

const setupStartWarnClass = cssClass("camSetupStartWarn", css`
  font-size: 1.4rem;
  color: var(--msg-warning);
  text-align: left;
  line-height: 1.3;
`)

/** The Stock button on the 3D toolbar ([R195]). */
const stockToolBtnClass = cssClass("stepStockBtn", css`
  height: 38px;
  padding: 0 10px;
  font-size: 1.5rem;
  font-weight: 600;
`)

const stockDialogModalClass = cssClass("camStockDialogModal", css`
  background: rgba(0, 0, 0, 0.15);
`)

const setupListClass = cssClass("camSetupList", css`
  flex: 1 1 0;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 6px;
`)

const setupPickerRowClass = cssClass("camSetupPickerRow", css`
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto auto;
  gap: 5px;
  align-items: center;
`)

const setupSelectClass = cssClass("camSetupSelect", css`
  height: 32px;
  padding: 0 8px;
  border-radius: 5px;
  border: 1px solid var(--border);
  background: var(--input-bg, var(--card-bg));
  color: var(--text);
  font-size: 1.4rem;
`)

const setupSmallBtnClass = cssClass("camSetupSmallBtn", css`
  height: 32px;
  padding: 0 9px;
  font-size: 1.35rem;
`)

const setupSegTrack6Class = cssClass("camSetupSegTrack6", css`
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  gap: 4px;
  padding: 4px;
  border-radius: 10px;
  background: var(--card-bg);
`)

const setupTiltRowClass = cssClass("camSetupTiltRow", css`
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
  align-items: stretch;
`)

const setupTiltTileClass = cssClass("camSetupTiltTile", css`
  height: 46px;
  padding: 0 12px;
  border: 2px solid transparent;
  border-radius: 10px;
  background: var(--card-bg);
  color: var(--text);
  font-size: 1.7rem;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  touch-action: manipulation;
  box-sizing: border-box;
`)

cssClass("camSetupTiltTile:hover", css`
  background: var(--menu-hover);
`)

const setupTiltTileActiveClass = cssClass("camSetupTiltTileActive", css`
  border-color: #2f74d0;
  background: rgba(47, 116, 208, 0.16);
  color: var(--text);
  box-shadow: none;
`)

const setupOriginHeaderClass = cssClass("camSetupOriginHeader", css`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
`)

const setupOriginActiveLabelClass = cssClass("camSetupOriginActiveLabel", css`
  font-size: 1.35rem;
  font-weight: 700;
  color: #22c55e;
  white-space: nowrap;
`)

const setupOriginActiveLabelMutedClass = cssClass("camSetupOriginActiveLabelMuted", css`
  font-size: 1.35rem;
  font-weight: 600;
  color: var(--muted);
  white-space: nowrap;
`)

const setupOriginPadWrapClass = cssClass("camSetupOriginPadWrap", css`
  padding: 20px 26px;
  border-radius: 12px;
  background: var(--card-bg);
  display: flex;
  align-items: center;
  justify-content: center;
`)

const setupOriginStockRectClass = cssClass("camSetupOriginStockRect", css`
  position: relative;
  width: 224px;
  max-width: 100%;
  height: 104px;
  border-radius: 6px;
  border: 2px solid var(--card-border);
  background: rgba(47, 116, 208, 0.08);
  box-sizing: border-box;
`)

const setupOriginStockRoundClass = cssClass("camSetupOriginStockRound", css`
  position: relative;
  width: 104px;
  height: 104px;
  border-radius: 50%;
  border: 2px solid var(--card-border);
  background: rgba(47, 116, 208, 0.08);
  box-sizing: border-box;
`)

const setupOriginStockSvgClass = cssClass("camSetupOriginStockSvg", css`
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  pointer-events: none;
`)

const setupOriginNodeBtnClass = cssClass("camOriginNodeBtn", css`
  position: absolute;
  transform: translate(-50%, -50%);
  width: 40px;
  height: 40px;
  padding: 0;
  border: none;
  border-radius: 50%;
  background: transparent;
  box-shadow: none;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  touch-action: manipulation;
`)

const setupOriginNodeBtnActiveClass = cssClass("camOriginNodeBtnActive", css`
  background: transparent;
  box-shadow: none;
`)

cssClass("camOriginNodeBtn:disabled", css`
  opacity: 0.35;
  cursor: not-allowed;
`)

const setupOriginNodeDotClass = cssClass("camOriginNodeDot", css`
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: var(--panel-bg);
  border: 2px solid var(--muted);
  display: flex;
  align-items: center;
  justify-content: center;
  color: #ffffff;
  box-sizing: border-box;
  transition: transform 120ms ease, border-color 120ms ease, background 120ms ease, box-shadow 120ms ease;
`)

cssClass("camOriginNodeBtn:hover:not(:disabled) .camOriginNodeDot", css`
  transform: scale(1.2);
  border-color: var(--text);
`)

const setupOriginNodeDotActiveClass = cssClass("camOriginNodeDotActive", css`
  width: 22px;
  height: 22px;
  background: #22c55e;
  border: 2px solid #ffffff;
  box-shadow: 0 0 0 4px rgba(34, 197, 94, 0.28), 0 0 12px rgba(34, 197, 94, 0.55);
`)

const srOnlyClass = cssClass("camSrOnly", css`
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
`)

const setupZLockedClass = cssClass("camSetupZLocked", css`
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--card-bg);
  color: var(--muted);
  font-size: 1.4rem;
  font-weight: 600;
  text-align: left;
`)

const setupFields2Class = cssClass("camSetupFields2", css`
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
`)

const setupFields3Class = cssClass("camSetupFields3", css`
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 6px;
`)

const setupFieldClass = cssClass("camSetupField", css`
  display: flex;
  flex-direction: column;
  gap: 2px;
`)

const setupFieldLabelClass = cssClass("camSetupFieldLabel", css`
  font-size: 1.2rem;
  color: var(--muted);
`)

const stockSheetDialogClass = cssClass("camStockSheetDialog", css`
  width: min(92vw, 440px);
  padding: 18px 20px 16px;
  gap: 14px;
  border: 1px solid var(--card-border);
  border-radius: 14px;
`)

cssClass("camStockSheetDialog .dialogFooter", css`
  border-top: none;
  padding-top: 2px;
`)

cssClass("camStockSheetDialog .dialogPrimaryBtn", css`
  border-radius: 8px;
  min-width: 96px;
  height: 42px;
`)

const stockSheetBodyClass = cssClass("camStockSheetBody", css`
  display: flex;
  flex-direction: column;
  gap: 0;
  max-height: 78vh;
  overflow-y: auto;
`)

const stockSheetSectionClass = cssClass("camStockSheetSection", css`
  display: flex;
  flex-direction: column;
  gap: 14px;
`)

const stockHeaderRowClass = cssClass("camStockHeaderRow", css`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
`)

const stockHeaderTitleClass = cssClass("camStockHeaderTitle", css`
  font-size: 2.3rem;
  font-weight: 700;
  color: var(--text);
  letter-spacing: -0.01em;
`)

const stockSizeBadgeClass = cssClass("camStockSizeBadge", css`
  padding: 5px 11px;
  border-radius: 999px;
  background: rgba(47, 116, 208, 0.16);
  color: #6db3ff;
  font-size: 1.45rem;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
`)

const stockFieldLabelClass = cssClass("camStockFieldLabel", css`
  font-size: 1.35rem;
  font-weight: 600;
  color: var(--muted);
  white-space: nowrap;
`)

const stockMaterialRowClass = cssClass("camStockMaterialRow", css`
  display: flex;
  align-items: center;
  gap: 10px;
`)

const stockMaterialSelectClass = cssClass("camStockMaterialSelect", css`
  flex: 1;
  min-width: 0;
  height: 44px;
  padding: 0 12px;
  background: var(--card-bg);
  color: var(--text);
  border: none;
  border-radius: 10px;
  font-size: 1.65rem;
  font-weight: 600;
  box-sizing: border-box;
  cursor: pointer;
`)

const stockShapeGridClass = cssClass("camStockShapeGrid", css`
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
`)

const holdingKindGridClass = cssClass("camHoldingKindGrid", css`
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
`)

const holdingGroupClass = cssClass("camHoldingGroup", css`
  display: flex;
  flex-direction: column;
  gap: 8px;
`)

const holdingNoteInputClass = cssClass("camHoldingNoteInput", css`
  width: 100%;
  height: 44px;
  padding: 0 12px;
  background: var(--card-bg);
  color: var(--text);
  border: none;
  border-radius: 10px;
  font-size: 1.55rem;
  font-weight: 500;
  box-sizing: border-box;
`)

const stockShapeTileClass = cssClass("camStockShapeTile", css`
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 12px 8px 10px;
  border-radius: 12px;
  border: 2px solid transparent;
  background: var(--card-bg);
  color: var(--muted);
  cursor: pointer;
  touch-action: manipulation;
  transition: background 120ms ease, border-color 120ms ease, color 120ms ease;
`)

const stockShapeTileActiveClass = cssClass("camStockShapeTileActive", css`
  border-color: #2f74d0;
  background: rgba(47, 116, 208, 0.16);
  color: var(--text);
  box-shadow: 0 0 0 1px rgba(47, 116, 208, 0.25);
`)

const stockShapeIconClass = cssClass("camStockShapeIcon", css`
  display: flex;
  align-items: center;
  justify-content: center;
  color: inherit;
`)

const stockShapeLabelClass = cssClass("camStockShapeLabel", css`
  font-size: 1.45rem;
  font-weight: 600;
  letter-spacing: 0.01em;
`)

const stockSegTrackClass = cssClass("camStockSegTrack", css`
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 4px;
  padding: 4px;
  border-radius: 10px;
  background: var(--card-bg);
`)

const stockSegTrack3Class = cssClass("camStockSegTrack3", css`
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 4px;
  padding: 4px;
  border-radius: 10px;
  background: var(--card-bg);
`)

const stockSegTrack4Class = cssClass("camStockSegTrack4", css`
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 4px;
  padding: 4px;
  border-radius: 10px;
  background: var(--card-bg);
`)

const stockSegPillClass = cssClass("camStockSegPill", css`
  height: 38px;
  padding: 0 6px;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--muted);
  font-size: 1.45rem;
  font-weight: 600;
  cursor: pointer;
  touch-action: manipulation;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`)

const stockSegPillActiveClass = cssClass("camStockSegPillActive", css`
  background: #2f74d0;
  color: #ffffff;
  box-shadow: none;
`)

cssClass("camStockSegPill:disabled", css`
  opacity: 0.4;
  cursor: not-allowed;
`)

const stockDimGrid2Class = cssClass("camStockDimGrid2", css`
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
`)

const stockDimGrid3Class = cssClass("camStockDimGrid3", css`
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
`)

const stockDimTileClass = cssClass("camStockDimTile", css`
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  justify-content: center;
  gap: 3px;
  min-height: 62px;
  padding: 10px 12px;
  border: none;
  border-radius: 10px;
  background: var(--card-bg);
  color: var(--text);
  text-align: left;
  cursor: pointer;
  touch-action: manipulation;
  box-sizing: border-box;
`)

cssClass("camStockDimTile:hover", css`
  background: var(--menu-hover);
`)

const stockDimLabelClass = cssClass("camStockDimLabel", css`
  font-size: 1.1rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--muted);
  white-space: nowrap;
`)

const stockDimValueClass = cssClass("camStockDimValue", css`
  font-size: 1.85rem;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  color: var(--text);
  white-space: nowrap;
`)

const setupNumInputClass = cssClass("camSetupNumInput", css`
  width: 100%;
  box-sizing: border-box;
  height: 40px;
  padding: 0 10px;
  border-radius: 6px;
  border: none;
  background: var(--card-bg);
  color: var(--text);
  font-size: 1.55rem;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  text-align: right;
  cursor: pointer;
  touch-action: manipulation;
`)

/** Bottom (work Z) of the drawn starting stock: the in-process solid's lowest point, else the placed stock's ([R191]). */
function solidBottomZ(ev: EvaluatedSetup, solid: StockSolidMesh | undefined): number {
  if (!solid || solid.positions.length < 9) return ev.workStockBounds.min[2];
  const uZ = ev.basis[2];
  const pos = solid.positions;
  let min = Infinity;
  for (let i = 0; i < pos.length; i += 3) {
    const z = pos[i] * uZ[0] + pos[i + 1] * uZ[1] + pos[i + 2] * uZ[2];
    if (z < min) min = z;
  }
  return min - ev.originOriented[2];
}
