import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useProjectStore } from '../../store/useProjectStore';
import { getStockById, STOCK_LIBRARY } from '../../data/stockLibrary';
import {
  AIAssemblyStep,
  AIChatTurn,
  AIClarifyingQuestion,
  AIParamSpec,
  Part,
  PartGroup,
} from '../../types/woodcraft';
import {
  buildPlanSessionObject,
  evaluatePromptClarity,
  generateOrUpdateCarpentryPlan,
  recomputePlanParametersLocally,
  STORAGE_KEY_GEMINI_API,
} from '../../utils/aiPlanOrchestrator';
import { CarpentryPhysicsReport } from '../../utils/carpentryPhysicsAuditor';
import {
  buildScrapProject3D,
  parseFreeTextScrapInventory,
  ScrapProjectIdea,
  ScrapWoodItem,
  suggestProjectsFromScrapAI,
} from '../../utils/scrapWoodAdvisor';
import { StudioPreview3D } from './StudioPreview3D';
import {
  AlertTriangle,
  ArrowUp,
  Blocks,
  Camera,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  Home,
  ImagePlus,
  KeyRound,
  Layers,
  Loader2,
  Maximize2,
  PackageOpen,
  Palette,
  Plus,
  RotateCcw,
  Sliders,
  Sparkles,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import { IconAiBlueprint, IconScrapWood } from '../icons/WoodCraftIcons';

interface Props {
  isOpen: boolean;
  onClose: () => void;
}

const QUICK_STARTERS = [
  'נדנדת גינה תלויה עם מסגרת A-Frame',
  'פרגולת עץ עם ספסל פינתי מובנה',
  'שולחן עבודה לנגרייה עם מדף תחתון',
  'מגדל למידה מונטסורי בטיחותי לילדים',
  'ספריית נישה מעץ בירץ׳ עם תאים',
  'אדנית מדורגת ב-3 מפלסים למרפסת',
];

export const AIPlanStudioModal: React.FC<Props> = ({ isOpen, onClose }) => {
  const room = useProjectStore((s) => s.room);
  const savedSession = useProjectStore((s) => s.aiPlanSession);
  const applyGeneratedProduct = useProjectStore((s) => s.applyGeneratedProduct);
  const requestCameraView = useProjectStore((s) => s.requestCameraView);

  // API Key State
  const [apiKey, setApiKey] = useState<string>(
    () => localStorage.getItem(STORAGE_KEY_GEMINI_API) || ''
  );
  const [keyDraft, setKeyDraft] = useState<string>(apiKey);
  const [showKeyText, setShowKeyText] = useState(false);
  const [editingKey, setEditingKey] = useState(false);

  // Top Studio Mode & Quality Tier
  const [studioTab, setStudioTab] = useState<'plan' | 'scrap'>('plan');
  const [qualityMode, setQualityMode] = useState<'max' | 'fast'>('max');

  // Active Plan State
  const [productName, setProductName] = useState<string>('');
  const [engineeringSummaryHe, setEngineeringSummaryHe] = useState<string>('');
  const [dslCode, setDslCode] = useState<string>('');
  const [parts, setParts] = useState<Part[]>([]);
  const [groups, setGroups] = useState<PartGroup[]>([]);
  const [paramSpecs, setParamSpecs] = useState<AIParamSpec[]>([]);
  const [paramValues, setParamValues] = useState<Record<string, number>>({});
  const [assemblySteps, setAssemblySteps] = useState<AIAssemblyStep[]>([]);
  const [physicsReport, setPhysicsReport] =
    useState<CarpentryPhysicsReport | null>(null);
  const [diagnosticUrl, setDiagnosticUrl] = useState<string>('');
  const [visionPassed, setVisionPassed] = useState<boolean>(true);
  const [repairsCount, setRepairsCount] = useState<number>(0);

  // Conversation & Clarifier State
  const [chatHistory, setChatHistory] = useState<AIChatTurn[]>([]);
  const [promptInput, setPromptInput] = useState<string>('');
  const [attachedImage, setAttachedImage] = useState<string | undefined>();
  const [useRoomBounds, setUseRoomBounds] = useState<boolean>(false);
  const [showStockConstraint, setShowStockConstraint] = useState<boolean>(false);
  const [availableStockText, setAvailableStockText] = useState<string>('');

  const [pendingClarifier, setPendingClarifier] = useState<{
    originalPrompt: string;
    originalImage?: string;
    greetingHe: string;
    questions: AIClarifyingQuestion[];
    selectedAnswers: Record<string, string>;
  } | null>(null);

  // Async Execution State
  const [isBusy, setIsBusy] = useState<boolean>(false);
  const [progressStage, setProgressStage] = useState<{
    text: string;
    step: number;
    total: number;
  } | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // 3D Preview Controls
  const [explodePct, setExplodePct] = useState<number>(0);
  const [activeStep, setActiveStep] = useState<number | null>(null);
  const [colorByGroup, setColorByGroup] = useState<boolean>(false);
  const [showDiagnosticSheet, setShowDiagnosticSheet] = useState<boolean>(false);
  const [cameraResetKey, setCameraResetKey] = useState<number>(1);
  const [selectedPreviewPartId, setSelectedPreviewPartId] = useState<
    string | null
  >(null);
  const [slidersExpanded, setSlidersExpanded] = useState<boolean>(true);

  // Scrap Wood Advisor Tab State
  const [scrapFreeText, setScrapFreeText] = useState<string>('');
  const [scrapHintText, setScrapHintText] = useState<string>('');
  const [scrapItems, setScrapItems] = useState<ScrapWoodItem[]>([
    { id: 'sc-1', stockId: 'pine-5x10', lengthMm: 1800, quantity: 4 },
    { id: 'sc-2', stockId: 'pine-2.5x10', lengthMm: 1400, quantity: 5 },
  ]);
  const [scrapIdeas, setScrapIdeas] = useState<ScrapProjectIdea[]>([]);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const chatScrollRef = useRef<HTMLDivElement | null>(null);
  const hydratedSessionRef = useRef<string>('');

  // Hydrate from persisted `aiPlanSession` in store when opening
  useEffect(() => {
    if (!isOpen || !savedSession || !savedSession.dslCode) return;
    if (hydratedSessionRef.current === savedSession.dslCode) return;

    try {
      const parsedBoards = savedSession.availableStockText
        ? parseFreeTextScrapInventory(savedSession.availableStockText)
        : undefined;
      const recomputed = recomputePlanParametersLocally(
        savedSession.dslCode,
        savedSession.paramValues || {},
        {
          room,
          useRoomBounds: savedSession.useRoomBounds,
          availableBoards: parsedBoards,
        }
      );

      hydratedSessionRef.current = savedSession.dslCode;
      setProductName(savedSession.productName);
      setEngineeringSummaryHe(savedSession.engineeringSummaryHe);
      setDslCode(savedSession.dslCode);
      setParts(recomputed.parts);
      setGroups(recomputed.groups);
      setParamSpecs(recomputed.paramSpecs);
      setParamValues(recomputed.paramValues);
      setAssemblySteps(recomputed.assemblySteps);
      setPhysicsReport(recomputed.physicsReport);
      setChatHistory(savedSession.chatHistory || []);
      setAvailableStockText(savedSession.availableStockText || '');
      setShowStockConstraint(Boolean(savedSession.availableStockText));
      setUseRoomBounds(Boolean(savedSession.useRoomBounds));
      setQualityMode(savedSession.qualityMode || 'max');
      setVisionPassed(savedSession.lastAuditSummary?.visionPassed ?? true);
      setRepairsCount(savedSession.lastAuditSummary?.repairsCount ?? 0);
      setCameraResetKey((k) => k + 1);
    } catch {
      // Ignore stale session script errors
    }
  }, [isOpen, savedSession, room]);

  useEffect(() => {
    if (chatScrollRef.current) {
      chatScrollRef.current.scrollTop = chatScrollRef.current.scrollHeight;
    }
  }, [chatHistory, pendingClarifier, isBusy, progressStage]);

  const parsedMainAvailableBoards = useMemo(
    () =>
      availableStockText.trim()
        ? parseFreeTextScrapInventory(availableStockText)
        : undefined,
    [availableStockText]
  );

  if (!isOpen) return null;

  const hasValidKey = apiKey.trim().length > 12;
  const hasModel = parts.length > 0;

  const handleSaveApiKey = () => {
    const trimmed = keyDraft.trim();
    localStorage.setItem(STORAGE_KEY_GEMINI_API, trimmed);
    setApiKey(trimmed);
    setEditingKey(false);
    setErrorMsg(null);
  };

  const handleResetSession = () => {
    hydratedSessionRef.current = '';
    setProductName('');
    setEngineeringSummaryHe('');
    setDslCode('');
    setParts([]);
    setGroups([]);
    setParamSpecs([]);
    setParamValues({});
    setAssemblySteps([]);
    setPhysicsReport(null);
    setDiagnosticUrl('');
    setChatHistory([]);
    setPendingClarifier(null);
    setExplodePct(0);
    setActiveStep(null);
    setErrorMsg(null);
  };

  const handleImageFile = (file: File) => {
    if (!file.type.startsWith('image/')) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setAttachedImage(reader.result);
      }
    };
    reader.readAsDataURL(file);
  };

  const executePlanBuild = async (params: {
    promptText: string;
    imageUrl?: string;
    answers?: Array<{ questionHe: string; answerHe: string }>;
  }) => {
    setIsBusy(true);
    setErrorMsg(null);
    setPendingClarifier(null);
    setShowDiagnosticSheet(false);

    const userTurn: AIChatTurn = {
      id: `turn-u-${Date.now()}`,
      role: 'user',
      textHe:
        params.answers && params.answers.length > 0
          ? `${params.promptText} (${params.answers
              .map((a) => a.answerHe)
              .join(' · ')})`
          : params.promptText,
      imageDataUrl: params.imageUrl,
      timestamp: Date.now(),
    };

    const nextHistoryBase = [...chatHistory, userTurn];
    setChatHistory(nextHistoryBase);

    const currentSessionSnapshot = dslCode
      ? {
          productName,
          engineeringSummaryHe,
          dslCode,
          paramSpecs,
          paramValues,
          assemblySteps,
          chatHistory,
          availableStockText,
          useRoomBounds,
          qualityMode,
        }
      : null;

    try {
      const result = await generateOrUpdateCarpentryPlan({
        apiKey,
        userPrompt: params.promptText,
        clarificationAnswers: params.answers,
        imageDataUrl: params.imageUrl,
        availableBoards: parsedMainAvailableBoards,
        availableStockText: availableStockText.trim() || undefined,
        room,
        useRoomBounds,
        qualityMode,
        existingSession: currentSessionSnapshot,
        onProgress: (text, step, total) =>
          setProgressStage({ text, step, total }),
      });

      const assistantTurn: AIChatTurn = {
        id: `turn-a-${Date.now()}`,
        role: 'assistant',
        textHe:
          result.engineeringSummaryHe ||
          `התוכנית "${result.productName}" מוכנה (${result.parts.length} חלקים).`,
        timestamp: Date.now(),
      };

      setProductName(result.productName);
      setEngineeringSummaryHe(result.engineeringSummaryHe);
      setDslCode(result.dslCode);
      hydratedSessionRef.current = result.dslCode;
      setParts(result.parts);
      setGroups(result.groups);
      setParamSpecs(result.paramSpecs);
      setParamValues(result.paramValues);
      setAssemblySteps(result.assemblySteps);
      setPhysicsReport(result.physicsReport);
      setDiagnosticUrl(result.diagnosticSheet.compositeDataUrl);
      setVisionPassed(result.visionPassed);
      setRepairsCount(result.repairsCount);
      setChatHistory([...nextHistoryBase, assistantTurn]);
      setActiveStep(null);
      setExplodePct(0);
      setCameraResetKey((k) => k + 1);
    } catch (err: any) {
      setErrorMsg(err?.message || 'שגיאה ביצירת התוכנית מול Gemini API');
    } finally {
      setIsBusy(false);
      setProgressStage(null);
    }
  };

  const handleSubmitPrompt = async (overrideText?: string) => {
    const text = (overrideText ?? promptInput).trim();
    if ((!text && !attachedImage) || isBusy) return;

    const currentImg = attachedImage;
    setPromptInput('');
    setAttachedImage(undefined);
    setErrorMsg(null);

    // If modifying an existing 3D plan in follow-up chat, apply directly without re-interrogating
    if (dslCode) {
      await executePlanBuild({
        promptText: text || 'עדכן לפי התמונה המצורפת',
        imageUrl: currentImg,
      });
      return;
    }

    // Stage 1: Master Carpenter Clarifier Gate for brand-new plans
    setIsBusy(true);
    setProgressStage({
      text: 'הנגר בוחן את הבקשה ומזהה החלטות תכנוניות...',
      step: 1,
      total: 4,
    });

    try {
      const clarity = await evaluatePromptClarity({
        apiKey,
        prompt: text || 'בנה רהיט עץ לפי התמונה המצורפת',
        imageDataUrl: currentImg,
        availableStockText: availableStockText.trim() || undefined,
        room,
        useRoomBounds,
      });

      if (clarity.needsClarification && clarity.questions.length > 0) {
        const defaults: Record<string, string> = {};
        for (const q of clarity.questions) {
          const recIdx = Math.max(
            0,
            Math.min(q.options.length - 1, q.recommendedIndex ?? 0)
          );
          if (q.options[recIdx]) {
            defaults[q.id] = q.options[recIdx];
          }
        }
        setPendingClarifier({
          originalPrompt: text || 'רהיט עץ לפי תמונת ההשראה',
          originalImage: currentImg,
          greetingHe: clarity.carpenterGreetingHe,
          questions: clarity.questions,
          selectedAnswers: defaults,
        });
        setIsBusy(false);
        setProgressStage(null);
        return;
      }
    } catch {
      // If clarifier encounters a transient hiccup, proceed straight to building
    }

    await executePlanBuild({
      promptText: text || 'רהיט עץ לפי תמונת ההשראה',
      imageUrl: currentImg,
    });
  };

  const handleSliderChange = (key: string, nextVal: number) => {
    const nextMap = { ...paramValues, [key]: nextVal };
    setParamValues(nextMap);
    if (!dslCode) return;

    try {
      const updated = recomputePlanParametersLocally(dslCode, nextMap, {
        room,
        useRoomBounds,
        availableBoards: parsedMainAvailableBoards,
      });
      setParts(updated.parts);
      setGroups(updated.groups);
      setAssemblySteps(updated.assemblySteps);
      setPhysicsReport(updated.physicsReport);
    } catch {
      // Keep last valid geometry if extreme slider combo fails
    }
  };

  const handleBrainstormScrap = async () => {
    if (isBusy) return;
    setIsBusy(true);
    setErrorMsg(null);
    setProgressStage({
      text: 'מנתח את שאריות העץ ומתכנן 3 רעיונות מותאמים...',
      step: 1,
      total: 2,
    });
    try {
      const ideas = await suggestProjectsFromScrapAI({
        apiKey,
        scrapItems,
        userPreferenceHe: scrapHintText,
      });
      setScrapIdeas(ideas);
    } catch (err: any) {
      setErrorMsg(err?.message || 'שגיאה בניתוח השאריות');
    } finally {
      setIsBusy(false);
      setProgressStage(null);
    }
  };

  const handleBuildScrapIdea = async (idea: ScrapProjectIdea) => {
    if (isBusy) return;
    setIsBusy(true);
    setErrorMsg(null);
    setShowDiagnosticSheet(false);

    try {
      const out = await buildScrapProject3D({
        apiKey,
        ideaPromptHe: `${idea.titleHe} — ${idea.buildPromptHe}`,
        scrapItems,
        qualityMode,
        onProgress: (text, step, total) =>
          setProgressStage({ text, step, total }),
      });

      const summaryStock = scrapItems
        .map(
          (s) =>
            `${s.quantity}× ${getStockById(s.stockId).name} (${Math.round(
              s.lengthMm / 10
            )} ס"מ)`
        )
        .join(', ');

      setProductName(out.productName);
      setEngineeringSummaryHe(out.engineeringSummaryHe);
      setDslCode(out.dslCode);
      hydratedSessionRef.current = out.dslCode;
      setParts(out.parts);
      setGroups(out.groups);
      setParamSpecs(out.paramSpecs);
      setParamValues(out.paramValues);
      setAssemblySteps(out.assemblySteps);
      setPhysicsReport(out.physicsReport);
      setDiagnosticUrl(out.diagnosticSheet.compositeDataUrl);
      setVisionPassed(out.visionPassed);
      setRepairsCount(out.repairsCount);
      setAvailableStockText(summaryStock);
      setChatHistory([
        {
          id: `sc-u-${Date.now()}`,
          role: 'user',
          textHe: `בנייה משאריות עץ: ${idea.titleHe}`,
          timestamp: Date.now(),
        },
        {
          id: `sc-a-${Date.now()}`,
          role: 'assistant',
          textHe: out.engineeringSummaryHe,
          timestamp: Date.now(),
        },
      ]);
      setStudioTab('plan');
      setActiveStep(null);
      setExplodePct(0);
      setCameraResetKey((k) => k + 1);
    } catch (err: any) {
      setErrorMsg(err?.message || 'שגיאה בבניית פרויקט השאריות');
    } finally {
      setIsBusy(false);
      setProgressStage(null);
    }
  };

  const handleApplyToWorkspace = () => {
    if (parts.length === 0) return;
    const sessionToSave = dslCode
      ? buildPlanSessionObject(
          {
            productName: productName || 'תוכנית נגרות AI',
            engineeringSummaryHe,
            dslCode,
            parts,
            groups,
            paramSpecs,
            paramValues,
            assemblySteps,
            physicsReport:
              physicsReport || {
                passed: true,
                groundedParts: parts,
                issues: [],
                illegalCollisions: [],
                envelopeMm: { widthX: 0, heightY: 0, depthZ: 0 },
                centerOfMassXZ: [0, 0],
              },
            diagnosticSheet: {
              compositeDataUrl: diagnosticUrl,
              base64Png: '',
              quadrantUrls: { iso: '', front: '', side: '', top: '' },
            },
            visionPassed,
            visionNotesHe: '',
            repairsCount,
            modelUsed: '',
          },
          chatHistory,
          {
            availableStockText: availableStockText.trim() || undefined,
            useRoomBounds,
            qualityMode,
          }
        )
      : null;

    applyGeneratedProduct(
      productName || 'תוכנית נגרות AI',
      parts,
      groups,
      sessionToSave
    );
    requestCameraView('iso');
    onClose();
  };

  const activeStepObj =
    activeStep !== null
      ? assemblySteps.find((s) => s.stepNumber === activeStep) || null
      : null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 backdrop-blur-xs p-3 lg:p-5 select-none"
      onClick={onClose}
    >
      <div
        className="surface-modal rounded-2xl w-full max-w-[1320px] h-[88vh] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* TOP STUDIO HEADER */}
        <header className="h-13 px-4 border-b border-black/6 bg-white flex items-center justify-between shrink-0 gap-3">
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 rounded-lg bg-amber-500/12 border border-amber-500/25 flex items-center justify-center text-amber-700">
              <IconAiBlueprint size={18} />
            </div>
            <div>
              <h2 className="text-sm font-black tracking-tight text-[var(--text-primary)] leading-tight">
                סטודיו תכנון AI
              </h2>
              <p className="text-[11px] text-[var(--text-secondary)] leading-tight hidden sm:block">
                נגר וירטואלי · קוד תלת-ממד פרמטרי · בקרה פיזיקלית וויזואלית
              </p>
            </div>

            {hasValidKey && (
              <div className="flex items-center bg-slate-100 p-0.5 rounded-lg border border-black/5 ms-2">
                <button
                  type="button"
                  onClick={() => setStudioTab('plan')}
                  className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-bold cursor-pointer ${
                    studioTab === 'plan'
                      ? 'bg-white text-slate-900 shadow-2xs'
                      : 'text-slate-500 hover:text-slate-800'
                  }`}
                >
                  <Sparkles className="w-3.5 h-3.5 text-amber-600" />
                  <span>מחולל תוכניות</span>
                </button>
                <button
                  type="button"
                  onClick={() => setStudioTab('scrap')}
                  className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-bold cursor-pointer ${
                    studioTab === 'scrap'
                      ? 'bg-white text-slate-900 shadow-2xs'
                      : 'text-slate-500 hover:text-slate-800'
                  }`}
                >
                  <IconScrapWood size={14} />
                  <span>יועץ שאריות</span>
                </button>
              </div>
            )}
          </div>

          <div className="flex items-center gap-2">
            {/* Quality / Speed Mode Selector */}
            {hasValidKey && (
              <div
                className="hidden md:flex items-center bg-slate-100 p-0.5 rounded-lg border border-black/5"
                title="בחר עומק חשיבה ובקרה"
              >
                <button
                  type="button"
                  onClick={() => setQualityMode('max')}
                  className={`px-2 py-1 rounded-md text-[11px] font-bold flex items-center gap-1 cursor-pointer ${
                    qualityMode === 'max'
                      ? 'bg-slate-900 text-white shadow-2xs'
                      : 'text-slate-500 hover:text-slate-800'
                  }`}
                  title="Gemini 4 Carbon / Argon — חשיבה הנדסית מרחבית עמוקה"
                >
                  <Sparkles className="w-3 h-3 text-amber-400" />
                  <span>דיוק מקסימלי</span>
                </button>
                <button
                  type="button"
                  onClick={() => setQualityMode('fast')}
                  className={`px-2 py-1 rounded-md text-[11px] font-bold flex items-center gap-1 cursor-pointer ${
                    qualityMode === 'fast'
                      ? 'bg-slate-900 text-white shadow-2xs'
                      : 'text-slate-500 hover:text-slate-800'
                  }`}
                  title="Gemini 4 Hydrogen — בנייה אינטראקטיבית מהירה"
                >
                  <Zap className="w-3 h-3 text-sky-400" />
                  <span>מהיר</span>
                </button>
              </div>
            )}

            {/* API Key Status Button */}
            {hasValidKey && (
              <button
                type="button"
                onClick={() => {
                  setKeyDraft(apiKey);
                  setEditingKey((v) => !v);
                }}
                className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-bold bg-emerald-50 text-emerald-700 border border-emerald-200 hover:bg-emerald-100 cursor-pointer"
              >
                <KeyRound className="w-3.5 h-3.5" />
                <span>API מחובר</span>
              </button>
            )}

            {hasModel && (
              <button
                type="button"
                onClick={handleResetSession}
                disabled={isBusy}
                className="flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-semibold bg-slate-100 hover:bg-slate-200 text-slate-700 cursor-pointer"
                title="התחל תוכנית חדשה מאפס"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">תוכנית חדשה</span>
              </button>
            )}

            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-lg text-slate-400 hover:text-slate-800 hover:bg-slate-100 cursor-pointer"
              aria-label="סגור"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </header>

        {/* INLINE API KEY DRAWER WHEN EDITING */}
        {hasValidKey && editingKey && (
          <div className="px-4 py-2.5 bg-slate-50 border-b border-black/6 flex items-center gap-2">
            <KeyRound className="w-4 h-4 text-slate-500 shrink-0" />
            <input
              type={showKeyText ? 'text' : 'password'}
              dir="ltr"
              value={keyDraft}
              onChange={(e) => setKeyDraft(e.target.value)}
              placeholder="AIzaSy..."
              className="flex-1 max-w-md bg-white border border-slate-300 rounded-lg px-2.5 py-1 text-xs font-mono outline-none focus:border-amber-500"
            />
            <button
              type="button"
              onClick={() => setShowKeyText((s) => !s)}
              className="p-1.5 text-slate-500 hover:text-slate-800 cursor-pointer"
            >
              {showKeyText ? (
                <EyeOff className="w-3.5 h-3.5" />
              ) : (
                <Eye className="w-3.5 h-3.5" />
              )}
            </button>
            <button
              type="button"
              onClick={handleSaveApiKey}
              className="px-3 py-1 rounded-lg bg-slate-900 text-white text-xs font-bold cursor-pointer"
            >
              שמור מפתח
            </button>
            <button
              type="button"
              onClick={() => {
                localStorage.removeItem(STORAGE_KEY_GEMINI_API);
                setApiKey('');
                setKeyDraft('');
                setEditingKey(false);
              }}
              className="px-2.5 py-1 rounded-lg text-xs font-semibold text-red-600 hover:bg-red-50 cursor-pointer"
            >
              נתק
            </button>
          </div>
        )}

        {/* NO API KEY ONBOARDING SCREEN (Honest AI-Only Gate) */}
        {!hasValidKey ? (
          <div className="flex-1 flex items-center justify-center p-6 bg-[var(--bg-app)]">
            <div className="surface-card rounded-2xl max-w-md w-full p-6 space-y-4 text-start">
              <div className="w-11 h-11 rounded-xl bg-amber-500/12 border border-amber-500/25 flex items-center justify-center text-amber-700">
                <KeyRound className="w-5 h-5" />
              </div>
              <div className="space-y-1">
                <h3 className="text-base font-black text-[var(--text-primary)]">
                  חיבור מפתח Gemini API
                </h3>
                <p className="text-xs text-[var(--text-secondary)] leading-relaxed">
                  מחולל התוכניות כותב קוד תלת-ממד פרמטרי ומבצע ביקורת פיזיקלית
                  וויזואלית מול מודלי Gemini. המפתח נשמר מקומית בדפדפן שלך בלבד.
                </p>
              </div>

              <div className="space-y-2">
                <div className="relative flex items-center">
                  <input
                    type={showKeyText ? 'text' : 'password'}
                    dir="ltr"
                    value={keyDraft}
                    onChange={(e) => setKeyDraft(e.target.value)}
                    placeholder="AIzaSy..."
                    className="w-full bg-white border border-slate-300 focus:border-amber-500 rounded-xl ps-3 pe-9 py-2 text-xs font-mono outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => setShowKeyText((s) => !s)}
                    className="absolute end-2.5 text-slate-400 hover:text-slate-700 cursor-pointer"
                  >
                    {showKeyText ? (
                      <EyeOff className="w-4 h-4" />
                    ) : (
                      <Eye className="w-4 h-4" />
                    )}
                  </button>
                </div>

                <button
                  type="button"
                  disabled={keyDraft.trim().length < 12}
                  onClick={handleSaveApiKey}
                  className="w-full py-2.5 rounded-xl bg-amber-600 hover:bg-amber-500 disabled:opacity-45 text-white text-xs font-bold cursor-pointer shadow-xs"
                >
                  חבר והפעל את סטודיו התכנון
                </button>
              </div>

              <div className="pt-3 border-t border-black/6 flex items-center justify-between text-xs">
                <a
                  href="https://aistudio.google.com/app/apikey"
                  target="_blank"
                  rel="noreferrer"
                  className="text-sky-700 hover:underline font-semibold"
                >
                  הנפקת מפתח חינמי ב-Google AI Studio ↗
                </a>
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    window.dispatchEvent(
                      new CustomEvent('woodcraft:open-modal', {
                        detail: 'templates',
                      })
                    );
                  }}
                  className="text-slate-600 hover:text-slate-900 font-semibold cursor-pointer"
                >
                  תבניות מוכנות
                </button>
              </div>
            </div>
          </div>
        ) : (
          /* MAIN 12-COLUMN SPLIT STUDIO BODY */
          <div className="flex-1 grid grid-cols-1 lg:grid-cols-12 min-h-0 overflow-hidden">
            {/* RIGHT COLUMN (5 Cols in RTL): CONVERSATIONAL CARPENTER + PARAMETRIC SLIDERS / SCRAP ADVISOR */}
            <div className="lg:col-span-5 border-b lg:border-b-0 lg:border-e border-black/6 bg-white flex flex-col min-h-0 overflow-hidden">
              {studioTab === 'plan' ? (
                <>
                  {/* Scrollable Conversation + Clarifier + Parametric Sliders */}
                  <div
                    ref={chatScrollRef}
                    className="flex-1 overflow-y-auto p-3.5 space-y-3"
                  >
                    {/* Empty State Quick Starters */}
                    {chatHistory.length === 0 &&
                      !pendingClarifier &&
                      !isBusy &&
                      !hasModel && (
                        <div className="space-y-3 py-2">
                          <div className="p-3 rounded-xl bg-amber-50/60 border border-amber-200/70 space-y-1">
                            <div className="text-xs font-bold text-slate-900">
                              מה נבנה היום?
                            </div>
                            <p className="text-[11px] text-slate-600 leading-relaxed">
                              תאר כל רהיט או מבנה עץ, צרף תמונת השראה מפינטרסט או
                              סקיצה ידנית, וציין אם יש לך קרשים קיימים במלאי.
                            </p>
                          </div>

                          <div className="space-y-1.5">
                            <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 block">
                              רעיונות להתחלה מהירה
                            </span>
                            <div className="flex flex-wrap gap-1.5">
                              {QUICK_STARTERS.map((preset) => (
                                <button
                                  key={preset}
                                  type="button"
                                  onClick={() => handleSubmitPrompt(preset)}
                                  className="px-2.5 py-1.5 rounded-lg bg-slate-50 hover:bg-amber-50 border border-slate-200 hover:border-amber-300 text-xs font-semibold text-slate-700 text-start cursor-pointer"
                                >
                                  {preset}
                                </button>
                              ))}
                            </div>
                          </div>
                        </div>
                      )}

                    {/* Conversation Turns */}
                    {chatHistory.map((turn) => (
                      <div
                        key={turn.id}
                        className={`rounded-xl p-3 text-xs leading-relaxed ${
                          turn.role === 'user'
                            ? 'bg-slate-900 text-white ms-4'
                            : 'bg-slate-50 border border-slate-200/90 text-slate-800 me-4'
                        }`}
                      >
                        {turn.imageDataUrl && (
                          <img
                            src={turn.imageDataUrl}
                            alt="תמונת השראה"
                            className="w-28 h-20 object-cover rounded-lg mb-2 border border-white/20"
                          />
                        )}
                        <p className="whitespace-pre-wrap select-text">
                          {turn.textHe}
                        </p>
                      </div>
                    ))}

                    {/* Master Carpenter Clarifying Questions Card */}
                    {pendingClarifier && !isBusy && (
                      <div className="rounded-xl border border-amber-300 bg-amber-50/55 p-3.5 space-y-3">
                        <div className="text-xs font-bold text-slate-900">
                          {pendingClarifier.greetingHe}
                        </div>

                        <div className="space-y-2.5">
                          {pendingClarifier.questions.map((q) => (
                            <div key={q.id} className="space-y-1">
                              <div className="text-[11px] font-bold text-slate-700">
                                {q.questionHe}
                              </div>
                              <div className="flex flex-wrap gap-1.5">
                                {q.options.map((opt, idx) => {
                                  const chosen =
                                    pendingClarifier.selectedAnswers[q.id] ===
                                    opt;
                                  return (
                                    <button
                                      key={opt}
                                      type="button"
                                      onClick={() =>
                                        setPendingClarifier((prev) =>
                                          prev
                                            ? {
                                                ...prev,
                                                selectedAnswers: {
                                                  ...prev.selectedAnswers,
                                                  [q.id]: opt,
                                                },
                                              }
                                            : null
                                        )
                                      }
                                      className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border cursor-pointer ${
                                        chosen
                                          ? 'bg-amber-600 text-white border-amber-600 shadow-2xs'
                                          : 'bg-white text-slate-700 border-slate-200 hover:border-amber-400'
                                      }`}
                                    >
                                      {opt}
                                      {idx === (q.recommendedIndex ?? 0) &&
                                      !chosen
                                        ? ' · מומלץ'
                                        : ''}
                                    </button>
                                  );
                                })}
                              </div>
                            </div>
                          ))}
                        </div>

                        <div className="flex items-center gap-2 pt-1">
                          <button
                            type="button"
                            onClick={() => {
                              const answers = pendingClarifier.questions.map(
                                (q) => ({
                                  questionHe: q.questionHe,
                                  answerHe:
                                    pendingClarifier.selectedAnswers[q.id] ||
                                    q.options[0] ||
                                    '',
                                })
                              );
                              executePlanBuild({
                                promptText: pendingClarifier.originalPrompt,
                                imageUrl: pendingClarifier.originalImage,
                                answers,
                              });
                            }}
                            className="flex-1 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold cursor-pointer"
                          >
                            שרטט ובנה תוכנית 3D
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              executePlanBuild({
                                promptText: pendingClarifier.originalPrompt,
                                imageUrl: pendingClarifier.originalImage,
                              })
                            }
                            className="px-3 py-2 rounded-lg bg-white hover:bg-slate-100 border border-slate-200 text-slate-600 text-xs font-semibold cursor-pointer"
                          >
                            דלג
                          </button>
                        </div>
                      </div>
                    )}

                    {/* Live Progress Indicator */}
                    {isBusy && progressStage && (
                      <div className="rounded-xl border border-sky-200 bg-sky-50/60 p-3 space-y-2">
                        <div className="flex items-center justify-between text-xs">
                          <span className="font-bold text-slate-800 flex items-center gap-2">
                            <Loader2 className="w-3.5 h-3.5 text-sky-600 animate-spin" />
                            <span>{progressStage.text}</span>
                          </span>
                          <span className="font-mono text-[11px] font-bold text-sky-700 tabular-nums">
                            {progressStage.step}/{progressStage.total}
                          </span>
                        </div>
                        <div className="h-1.5 rounded-full bg-sky-100 overflow-hidden">
                          <div
                            className="h-full bg-sky-600 rounded-full origin-right"
                            style={{
                              transform: `scaleX(${
                                progressStage.step / progressStage.total
                              })`,
                            }}
                          />
                        </div>
                      </div>
                    )}

                    {/* Error Notice */}
                    {errorMsg && (
                      <div className="rounded-xl border border-red-200 bg-red-50 p-3 text-xs text-red-800 flex items-start gap-2">
                        <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                        <span className="select-text">{errorMsg}</span>
                      </div>
                    )}

                    {/* Physics Warnings (if any non-fatal warnings like scrap deficit) */}
                    {physicsReport &&
                      physicsReport.issues.length > 0 &&
                      !isBusy && (
                        <div className="rounded-xl border border-amber-200 bg-amber-50/70 p-2.5 space-y-1">
                          {physicsReport.issues.map((iss, idx) => (
                            <div
                              key={idx}
                              className="text-[11px] text-amber-900 flex items-start gap-1.5"
                            >
                              <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0 mt-0.5" />
                              <span>{iss.messageHe}</span>
                            </div>
                          ))}
                        </div>
                      )}
                  </div>

                  {/* LIVE PARAMETRIC SLIDERS PANEL (Zero-Latency Local Recompute!) */}
                  {paramSpecs.length > 0 && (
                    <div className="border-t border-black/6 bg-slate-50/80 shrink-0">
                      <button
                        type="button"
                        onClick={() => setSlidersExpanded((v) => !v)}
                        className="w-full px-3.5 py-2 flex items-center justify-between text-xs font-bold text-slate-800 hover:bg-slate-100/70 cursor-pointer"
                      >
                        <span className="flex items-center gap-1.5">
                          <Sliders className="w-3.5 h-3.5 text-amber-600" />
                          <span>התאמת מידות ופרמטרים בזמן אמת</span>
                        </span>
                        <span className="text-[10px] font-mono text-slate-500 tabular-nums">
                          {slidersExpanded ? 'הסתר' : `${paramSpecs.length} פרמטרים`}
                        </span>
                      </button>

                      {slidersExpanded && (
                        <div className="px-3.5 pb-3 pt-1 grid grid-cols-1 sm:grid-cols-2 gap-x-3 gap-y-2 max-h-44 overflow-y-auto">
                          {paramSpecs.map((spec) => {
                            const val =
                              paramValues[spec.key] ?? spec.defaultValue;
                            const displayVal =
                              spec.unit === 'mm'
                                ? `${Math.round(val / 10)} ס"מ (${val})`
                                : spec.unit === 'deg'
                                ? `${val}°`
                                : `${val}`;
                            return (
                              <div key={spec.key} className="space-y-0.5">
                                <div className="flex items-center justify-between text-[11px]">
                                  <span className="font-semibold text-slate-700 truncate">
                                    {spec.labelHe}
                                  </span>
                                  <span className="font-mono font-bold text-slate-900 tabular-nums">
                                    {displayVal}
                                  </span>
                                </div>
                                <input
                                  type="range"
                                  min={spec.min}
                                  max={spec.max}
                                  step={spec.step}
                                  value={val}
                                  onChange={(e) =>
                                    handleSliderChange(
                                      spec.key,
                                      Number(e.target.value)
                                    )
                                  }
                                  className="w-full accent-amber-600 h-1.5 cursor-pointer"
                                />
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}

                  {/* COMPOSER BAR (Text + Reference Photo/Sketch + Room Bounds + Available Boards) */}
                  <div className="p-3 border-t border-black/6 bg-white space-y-2 shrink-0">
                    {/* Optional Available Boards Input Bar */}
                    {showStockConstraint && (
                      <div className="flex items-center gap-1.5 bg-amber-50/70 border border-amber-200 rounded-lg px-2.5 py-1.5">
                        <PackageOpen className="w-3.5 h-3.5 text-amber-700 shrink-0" />
                        <input
                          type="text"
                          value={availableStockText}
                          onChange={(e) =>
                            setAvailableStockText(e.target.value)
                          }
                          placeholder="קרשים במלאי: למשל 4 קורות אורן 5x10 אורך 240, בירץ׳ 120x80..."
                          className="flex-1 bg-transparent text-[11px] text-slate-800 outline-none"
                        />
                        {availableStockText && (
                          <button
                            type="button"
                            onClick={() => setAvailableStockText('')}
                            className="text-slate-400 hover:text-slate-700 cursor-pointer"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        )}
                      </div>
                    )}

                    {/* Attached Image Preview */}
                    {attachedImage && (
                      <div className="inline-flex items-center gap-2 bg-slate-100 rounded-lg p-1.5 pe-2.5 border border-slate-200">
                        <img
                          src={attachedImage}
                          alt="רפרנס"
                          className="w-10 h-10 object-cover rounded"
                        />
                        <span className="text-[11px] font-semibold text-slate-700">
                          תמונת השראה מצורפת
                        </span>
                        <button
                          type="button"
                          onClick={() => setAttachedImage(undefined)}
                          className="text-slate-400 hover:text-red-600 cursor-pointer"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    )}

                    {/* Context Chips Row */}
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <input
                        ref={fileInputRef}
                        type="file"
                        accept="image/*"
                        className="hidden"
                        onChange={(e) => {
                          const f = e.target.files?.[0];
                          if (f) handleImageFile(f);
                          e.target.value = '';
                        }}
                      />
                      <button
                        type="button"
                        onClick={() => fileInputRef.current?.click()}
                        className="flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-semibold bg-slate-100 hover:bg-slate-200 text-slate-700 cursor-pointer"
                        title="העלה תמונת השראה או סקיצה (ניתן גם להדביק ב-Ctrl+V)"
                      >
                        <ImagePlus className="w-3.5 h-3.5 text-sky-600" />
                        <span>תמונה / סקיצה</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => setShowStockConstraint((v) => !v)}
                        className={`flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-semibold border cursor-pointer ${
                          showStockConstraint || availableStockText.trim()
                            ? 'bg-amber-50 border-amber-300 text-amber-800'
                            : 'bg-slate-100 border-transparent text-slate-700 hover:bg-slate-200'
                        }`}
                      >
                        <PackageOpen className="w-3.5 h-3.5" />
                        <span>קרשים שיש לי</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => setUseRoomBounds((v) => !v)}
                        className={`flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-semibold border cursor-pointer ${
                          useRoomBounds
                            ? 'bg-emerald-50 border-emerald-300 text-emerald-800'
                            : 'bg-slate-100 border-transparent text-slate-700 hover:bg-slate-200'
                        }`}
                        title={
                          room.enabled
                            ? `התאם לחדר הפעיל (${Math.round(
                                room.width / 10
                              )}×${Math.round(room.depth / 10)} ס"מ)`
                            : 'התאם למידות החדר המוגדרות בפרויקט'
                        }
                      >
                        <Home className="w-3.5 h-3.5" />
                        <span>
                          התאם לחדר
                          {useRoomBounds
                            ? ` (${Math.round(room.width / 10)}×${Math.round(
                                room.depth / 10
                              )})`
                            : ''}
                        </span>
                      </button>
                    </div>

                    {/* Main Input Box */}
                    <div className="flex items-end gap-2">
                      <textarea
                        rows={2}
                        value={promptInput}
                        onChange={(e) => setPromptInput(e.target.value)}
                        onPaste={(e) => {
                          const items = e.clipboardData?.items;
                          if (!items) return;
                          for (let i = 0; i < items.length; i++) {
                            if (items[i].type.startsWith('image/')) {
                              const file = items[i].getAsFile();
                              if (file) handleImageFile(file);
                            }
                          }
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !e.shiftKey) {
                            e.preventDefault();
                            handleSubmitPrompt();
                          }
                        }}
                        placeholder={
                          hasModel
                            ? 'בקש שינוי בתוכנית (למשל: "תוסיף גגון הצללה", "תחליף רגליים ל-10×10")...'
                            : 'תאר מה תרצה לבנות (למשל: "נדנדת גינה רחבה עם ספסל ומשענת")...'
                        }
                        className="flex-1 resize-none bg-slate-50 border border-slate-200 focus:border-amber-500 rounded-xl px-3 py-2 text-xs text-slate-900 outline-none leading-relaxed"
                      />
                      <button
                        type="button"
                        disabled={
                          isBusy || (!promptInput.trim() && !attachedImage)
                        }
                        onClick={() => handleSubmitPrompt()}
                        className="h-10 w-10 rounded-xl bg-amber-600 hover:bg-amber-500 disabled:opacity-40 text-white flex items-center justify-center shrink-0 cursor-pointer shadow-xs"
                        title={hasModel ? 'עדכן תוכנית' : 'בנה תוכנית'}
                      >
                        {isBusy ? (
                          <Loader2 className="w-4 h-4 animate-spin" />
                        ) : (
                          <ArrowUp className="w-4 h-4" />
                        )}
                      </button>
                    </div>
                  </div>
                </>
              ) : (
                /* TAB 2: UPGRADED SCRAP WOOD ADVISOR */
                <div className="flex-1 overflow-y-auto p-3.5 space-y-3.5">
                  <div className="space-y-1.5">
                    <span className="text-[11px] font-bold text-slate-700 block">
                      הזנה מהירה בטקסט חופשי
                    </span>
                    <div className="flex gap-1.5">
                      <input
                        type="text"
                        value={scrapFreeText}
                        onChange={(e) => setScrapFreeText(e.target.value)}
                        placeholder="למשל: 4 קורות 5x10 באורך 180 ס״מ, 3 לוחות דק 120 ס״מ"
                        className="flex-1 bg-slate-50 border border-slate-200 rounded-lg px-2.5 py-1.5 text-xs outline-none focus:border-amber-500"
                      />
                      <button
                        type="button"
                        onClick={() => {
                          const parsed =
                            parseFreeTextScrapInventory(scrapFreeText);
                          if (parsed.length > 0) {
                            setScrapItems(parsed);
                            setScrapFreeText('');
                          }
                        }}
                        className="px-2.5 py-1.5 rounded-lg bg-slate-900 text-white text-xs font-bold cursor-pointer"
                      >
                        פענח
                      </button>
                    </div>
                  </div>

                  {/* Structured Scrap Inventory Rows */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-bold text-slate-700">
                        מלאי השאריות שלך ({scrapItems.length})
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          setScrapItems((prev) => [
                            ...prev,
                            {
                              id: `sc-${Date.now()}`,
                              stockId: 'pine-5x10',
                              lengthMm: 1200,
                              quantity: 2,
                            },
                          ])
                        }
                        className="text-[11px] font-bold text-amber-700 hover:text-amber-800 flex items-center gap-0.5 cursor-pointer"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        <span>הוסף שורה</span>
                      </button>
                    </div>

                    <div className="space-y-1.5 max-h-44 overflow-y-auto">
                      {scrapItems.map((item) => (
                        <div
                          key={item.id}
                          className="grid grid-cols-12 gap-1.5 items-center bg-slate-50 border border-slate-200 rounded-lg p-1.5"
                        >
                          <select
                            value={item.stockId}
                            onChange={(e) =>
                              setScrapItems((prev) =>
                                prev.map((r) =>
                                  r.id === item.id
                                    ? { ...r, stockId: e.target.value }
                                    : r
                                )
                              )
                            }
                            className="col-span-6 bg-white border border-slate-200 rounded px-1.5 py-1 text-[11px] font-semibold outline-none"
                          >
                            {STOCK_LIBRARY.filter(
                              (s) => s.category !== 'hardware'
                            ).map((s) => (
                              <option key={s.id} value={s.id}>
                                {s.name.replace(/קורת |פלטת /g, '')}
                              </option>
                            ))}
                          </select>
                          <input
                            type="number"
                            min={150}
                            max={4800}
                            value={item.lengthMm}
                            onChange={(e) =>
                              setScrapItems((prev) =>
                                prev.map((r) =>
                                  r.id === item.id
                                    ? {
                                        ...r,
                                        lengthMm:
                                          Number(e.target.value) || 600,
                                      }
                                    : r
                                )
                              )
                            }
                            className="col-span-3 bg-white border border-slate-200 rounded px-1 py-1 text-[11px] font-mono font-bold text-center tabular-nums"
                            title="אורך במ״מ"
                          />
                          <input
                            type="number"
                            min={1}
                            max={50}
                            value={item.quantity}
                            onChange={(e) =>
                              setScrapItems((prev) =>
                                prev.map((r) =>
                                  r.id === item.id
                                    ? {
                                        ...r,
                                        quantity: Math.max(
                                          1,
                                          Number(e.target.value) || 1
                                        ),
                                      }
                                    : r
                                )
                              )
                            }
                            className="col-span-2 bg-white border border-slate-200 rounded px-1 py-1 text-[11px] font-mono font-bold text-center tabular-nums"
                            title="כמות"
                          />
                          <button
                            type="button"
                            onClick={() =>
                              setScrapItems((prev) =>
                                prev.filter((r) => r.id !== item.id)
                              )
                            }
                            className="col-span-1 flex justify-center text-slate-400 hover:text-red-600 cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>

                  <input
                    type="text"
                    value={scrapHintText}
                    onChange={(e) => setScrapHintText(e.target.value)}
                    placeholder="כיוון מועדף אופציונלי (למשל: משהו לגינה / אחסון צעצועים)..."
                    className="w-full bg-slate-50 border border-slate-200 rounded-lg px-2.5 py-1.5 text-xs outline-none focus:border-amber-500"
                  />

                  <button
                    type="button"
                    disabled={isBusy || scrapItems.length === 0}
                    onClick={handleBrainstormScrap}
                    className="w-full py-2.5 rounded-xl bg-amber-600 hover:bg-amber-500 disabled:opacity-45 text-white text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer shadow-xs"
                  >
                    {isBusy ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <Sparkles className="w-4 h-4" />
                    )}
                    <span>הצע 3 פרויקטים מותאמים לשאריות</span>
                  </button>

                  {isBusy && progressStage && (
                    <div className="rounded-xl border border-sky-200 bg-sky-50/60 p-3 text-xs font-bold text-slate-800 flex items-center gap-2">
                      <Loader2 className="w-4 h-4 text-sky-600 animate-spin shrink-0" />
                      <span>{progressStage.text}</span>
                    </div>
                  )}

                  {errorMsg && (
                    <div className="rounded-xl border border-red-200 bg-red-50 p-2.5 text-xs text-red-700">
                      {errorMsg}
                    </div>
                  )}

                  {/* Suggested Scrap Ideas */}
                  <div className="space-y-2.5">
                    {scrapIdeas.map((idea) => (
                      <div
                        key={idea.id}
                        className="rounded-xl border border-slate-200 bg-slate-50/60 p-3 space-y-2"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="text-xs font-bold text-slate-900">
                            {idea.titleHe}
                          </div>
                          <span className="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 text-[10px] font-mono font-bold tabular-nums shrink-0">
                            {idea.estimatedUtilizationPct}% ניצולת
                          </span>
                        </div>
                        <p className="text-[11px] text-slate-600 leading-relaxed">
                          {idea.descriptionHe}
                        </p>
                        <div className="text-[10px] text-slate-500">
                          {idea.difficultyHe} · {idea.partsSummaryHe}
                        </div>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => handleBuildScrapIdea(idea)}
                          className="w-full py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold cursor-pointer"
                        >
                          בנה תוכנית 3D מלאה
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* LEFT COLUMN (7 Cols in RTL): DEDICATED INTERACTIVE 3D WORKBENCH + EXPLODED VIEW + IKEA STEPS */}
            <div className="lg:col-span-7 relative flex flex-col min-h-[340px] bg-[var(--bg-app)] overflow-hidden">
              {!hasModel ? (
                <div className="flex-1 flex flex-col items-center justify-center p-8 text-center">
                  <div className="w-14 h-14 rounded-2xl bg-white border border-black/6 shadow-2xs flex items-center justify-center text-slate-400 mb-3">
                    <Blocks className="w-7 h-7" />
                  </div>
                  <div className="text-sm font-bold text-slate-700">
                    משטח התצוגה התלת-ממדי
                  </div>
                  <p className="text-xs text-slate-500 max-w-xs mt-1 leading-relaxed">
                    לאחר שרטוט התוכנית תוכל לסובב את המודל ב-360°, לבצע פיצוץ
                    חלקים ולצפות בשלבי ההרכבה הממוספרים לפני העברה למשטח העבודה.
                  </p>
                </div>
              ) : (
                <>
                  {/* Top Floating 3D HUD */}
                  <div className="absolute top-3 inset-x-3 z-10 flex items-center justify-between gap-2 pointer-events-none">
                    <div className="pointer-events-auto bg-white/90 backdrop-blur-md border border-black/8 rounded-xl px-3 py-1.5 shadow-2xs flex items-center gap-2.5 flex-wrap">
                      <span className="text-xs font-black text-slate-900">
                        {productName}
                      </span>
                      {physicsReport && (
                        <span className="text-[11px] font-mono text-slate-500 tabular-nums">
                          {Math.round(physicsReport.envelopeMm.widthX / 10)}×
                          {Math.round(physicsReport.envelopeMm.depthZ / 10)}×
                          {Math.round(physicsReport.envelopeMm.heightY / 10)}{' '}
                          ס"מ
                        </span>
                      )}
                      <span className="text-[11px] font-mono font-bold text-slate-700 bg-slate-100 px-2 py-0.5 rounded-md tabular-nums">
                        <Layers className="w-3 h-3 inline me-1" />
                        {parts.length} חלקים
                      </span>
                      {physicsReport?.passed && visionPassed && (
                        <span className="text-[11px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-md flex items-center gap-1">
                          <CheckCircle2 className="w-3 h-3" />
                          <span>אושר הנדסית וויזואלית</span>
                        </span>
                      )}
                    </div>

                    <div className="pointer-events-auto flex items-center gap-1.5 bg-white/90 backdrop-blur-md border border-black/8 rounded-xl p-1 shadow-2xs">
                      <button
                        type="button"
                        onClick={() => setColorByGroup((c) => !c)}
                        className={`px-2 py-1 rounded-lg text-[11px] font-bold flex items-center gap-1 cursor-pointer ${
                          colorByGroup && !showDiagnosticSheet
                            ? 'bg-slate-900 text-white'
                            : 'text-slate-600 hover:bg-slate-100'
                        }`}
                        title="צבע חלקים לפי מכלולים"
                      >
                        <Palette className="w-3.5 h-3.5" />
                        <span className="hidden xl:inline">מכלולים</span>
                      </button>

                      {diagnosticUrl && (
                        <button
                          type="button"
                          onClick={() => setShowDiagnosticSheet((v) => !v)}
                          className={`px-2 py-1 rounded-lg text-[11px] font-bold flex items-center gap-1 cursor-pointer ${
                            showDiagnosticSheet
                              ? 'bg-slate-900 text-white'
                              : 'text-slate-600 hover:bg-slate-100'
                          }`}
                          title="הצג את דף 4 הזוויות שנבדק ב-Gemini Vision"
                        >
                          <Camera className="w-3.5 h-3.5" />
                          <span className="hidden xl:inline">4 זוויות</span>
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={() => setCameraResetKey((k) => k + 1)}
                        className="p-1.5 rounded-lg text-slate-600 hover:bg-slate-100 cursor-pointer"
                        title="מרכז מצלמה"
                      >
                        <Maximize2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  {/* Center Viewport: Either Live Interactive 3D Canvas OR 4-Angle Diagnostic Sheet */}
                  <div className="flex-1 min-h-0 relative">
                    {showDiagnosticSheet && diagnosticUrl ? (
                      <div className="w-full h-full bg-slate-900 flex items-center justify-center p-4 pt-14">
                        <img
                          src={diagnosticUrl}
                          alt="דף אבחון 4 זוויות"
                          className="max-w-full max-h-full object-contain rounded-xl border border-white/15"
                        />
                      </div>
                    ) : (
                      <StudioPreview3D
                        parts={parts}
                        groups={groups}
                        explodeFactor={explodePct / 100}
                        activeStep={activeStep}
                        colorByGroup={colorByGroup}
                        cameraResetKey={cameraResetKey}
                        selectedPartId={selectedPreviewPartId}
                        onSelectPart={setSelectedPreviewPartId}
                      />
                    )}

                    {/* Active IKEA Step Callout Banner */}
                    {activeStepObj && !showDiagnosticSheet && (
                      <div className="absolute bottom-3 inset-x-3 z-10 bg-white/94 backdrop-blur-md border border-amber-300 rounded-xl px-3.5 py-2.5 shadow-sm flex items-center justify-between gap-3">
                        <div className="min-w-0">
                          <div className="text-xs font-black text-slate-900">
                            שלב {activeStepObj.stepNumber} מתוך{' '}
                            {assemblySteps.length}: {activeStepObj.titleHe}
                          </div>
                          <div className="text-[11px] text-slate-600 truncate">
                            {activeStepObj.instructionHe}
                          </div>
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          <button
                            type="button"
                            disabled={activeStepObj.stepNumber <= 1}
                            onClick={() =>
                              setActiveStep(activeStepObj.stepNumber - 1)
                            }
                            className="p-1 rounded-lg bg-slate-100 hover:bg-slate-200 disabled:opacity-35 cursor-pointer"
                          >
                            <ChevronRight className="w-4 h-4" />
                          </button>
                          <button
                            type="button"
                            disabled={
                              activeStepObj.stepNumber >= assemblySteps.length
                            }
                            onClick={() =>
                              setActiveStep(activeStepObj.stepNumber + 1)
                            }
                            className="p-1 rounded-lg bg-slate-100 hover:bg-slate-200 disabled:opacity-35 cursor-pointer"
                          >
                            <ChevronLeft className="w-4 h-4" />
                          </button>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Bottom Interactive Controls: Exploded View + Step Selector + Import CTA */}
                  <footer className="px-4 py-2.5 bg-white border-t border-black/6 flex flex-wrap items-center justify-between gap-3 shrink-0">
                    <div className="flex items-center gap-4 flex-wrap">
                      {/* Exploded View Slider */}
                      <div className="flex items-center gap-2">
                        <span className="text-[11px] font-bold text-slate-600">
                          פיצוץ חלקים
                        </span>
                        <input
                          type="range"
                          min={0}
                          max={100}
                          value={explodePct}
                          onChange={(e) =>
                            setExplodePct(Number(e.target.value))
                          }
                          className="w-24 accent-amber-600 h-1.5 cursor-pointer"
                        />
                        <span className="text-[11px] font-mono font-bold text-slate-700 w-8 tabular-nums">
                          {explodePct}%
                        </span>
                      </div>

                      {/* IKEA Assembly Steps Selector */}
                      {assemblySteps.length > 0 && (
                        <div className="flex items-center gap-1 bg-slate-100 p-0.5 rounded-lg border border-black/5">
                          <button
                            type="button"
                            onClick={() => setActiveStep(null)}
                            className={`px-2 py-1 rounded-md text-[11px] font-bold cursor-pointer ${
                              activeStep === null
                                ? 'bg-white text-slate-900 shadow-2xs'
                                : 'text-slate-500 hover:text-slate-800'
                            }`}
                          >
                            כל השלבים
                          </button>
                          {assemblySteps.map((st) => (
                            <button
                              key={st.stepNumber}
                              type="button"
                              onClick={() => setActiveStep(st.stepNumber)}
                              className={`w-6 h-6 rounded-md text-[11px] font-mono font-bold tabular-nums cursor-pointer ${
                                activeStep === st.stepNumber
                                  ? 'bg-amber-600 text-white shadow-2xs'
                                  : 'text-slate-600 hover:bg-slate-200'
                              }`}
                              title={st.titleHe}
                            >
                              {st.stepNumber}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>

                    <button
                      type="button"
                      onClick={handleApplyToWorkspace}
                      className="px-4 py-2 rounded-xl bg-amber-600 hover:bg-amber-500 text-white text-xs font-black flex items-center gap-1.5 cursor-pointer shadow-xs"
                    >
                      <Check className="w-4 h-4" />
                      <span>פתח במשטח העבודה ({parts.length} חלקים)</span>
                    </button>
                  </footer>
                </>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
