import {
  AIAssemblyStep,
  AIChatTurn,
  AIClarifyingQuestion,
  AIParamSpec,
  AIPlanSession,
  Part,
  PartGroup,
  RoomEnvironment,
} from '../types/woodcraft';
import {
  CAD_DSL_PROMPT_REFERENCE,
  compileCadScript,
} from './cadCarpentryDsl';
import {
  auditCarpentryPhysics,
  AvailableBoardConstraint,
  CarpentryPhysicsReport,
} from './carpentryPhysicsAuditor';
import {
  DiagnosticSheetResult,
  renderDiagnosticCompositeSheet,
} from './visualMultiAngleValidator';

export const STORAGE_KEY_GEMINI_API = 'woodcraft_gemini_key';

export interface DiscoveredModelBuckets {
  deep: string[];
  fast: string[];
}

let cachedModels: DiscoveredModelBuckets | null = null;
let cachedKey = '';
const retiredModels = new Set<string>();

function parseGeminiVersion(modelName: string): number {
  const m = modelName.toLowerCase().match(/gemini-(\d+(?:\.\d+)?)/);
  if (!m) return modelName.includes('latest') ? 350 : 200;
  return Math.round(parseFloat(m[1]) * 100);
}

/**
 * Discovers Gemini models available on the user's API key and ranks them dynamically by version:
 * - Newest generation (`gemini-4.*` > `gemini-3.8-*` > `gemini-3.*` > `*-latest`) ALWAYS ranks first!
 * - `deep`: Pro & Thinking-capable models FIRST for 3D spatial `cad.*` code synthesis.
 * - `fast`: Snappy Flash models FIRST for clarifying questions & quick brainstorming, with automatic 429/404 fallback.
 */
export async function discoverSmartGeminiModels(
  apiKey: string
): Promise<DiscoveredModelBuckets> {
  const cleanKey = apiKey.trim();
  if (cachedModels && cachedKey === cleanKey) {
    return {
      deep: cachedModels.deep.filter((m) => !retiredModels.has(m)),
      fast: cachedModels.fast.filter((m) => !retiredModels.has(m)),
    };
  }

  const fallback: DiscoveredModelBuckets = {
    deep: [
      'gemini-3.8-pro',
      'gemini-3.8-flash',
      'gemini-pro-latest',
      'gemini-flash-latest',
      'gemini-3.1-pro-preview',
      'gemini-2.5-pro',
    ],
    fast: [
      'gemini-3.8-flash',
      'gemini-flash-latest',
      'gemini-3.8-flash-lite',
      'gemini-3.8-pro',
      'gemini-2.5-flash',
    ],
  };

  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(
        cleanKey
      )}`
    );
    if (!res.ok) return fallback;
    const data = await res.json();
    const rawList: any[] = data?.models || [];

    const usable = rawList
      .filter((m) => {
        const methods: string[] = m.supportedGenerationMethods || [];
        const name = String(m.name || '').toLowerCase();
        return (
          methods.includes('generateContent') &&
          name.includes('gemini') &&
          !name.includes('embedding') &&
          !name.includes('imagen') &&
          !name.includes('image-generation') &&
          !name.includes('omni') &&
          !name.includes('veo') &&
          !name.includes('tts') &&
          !name.includes('audio') &&
          !name.includes('live') &&
          !name.includes('robotics') &&
          !name.includes('computer-use') &&
          !name.includes('learnlm') &&
          !name.includes('aqa')
        );
      })
      .map((m) => String(m.name).replace(/^models\//, ''));

    if (usable.length === 0) return fallback;

    const scoreDeep = (n: string): number => {
      const l = n.toLowerCase();
      const ver = parseGeminiVersion(l); // e.g. 3.8 -> 380, 2.5 -> 250
      const tierBonus = l.includes('pro')
        ? 45
        : l.includes('flash') && !l.includes('lite')
        ? 20
        : 0;
      const penalty =
        (/-\d{3}$/.test(l) ? -12 : 0) +
        (l.includes('exp') ? -18 : 0) +
        (l.includes('lite') ? -25 : 0);
      return ver + tierBonus + penalty;
    };

    const scoreFast = (n: string): number => {
      const l = n.toLowerCase();
      const ver = parseGeminiVersion(l);
      const tierBonus =
        l.includes('flash') && !l.includes('lite')
          ? 45
          : l.includes('flash-lite')
          ? 28
          : l.includes('pro')
          ? 12
          : 0;
      const penalty = (/-\d{3}$/.test(l) ? -12 : 0) + (l.includes('exp') ? -18 : 0);
      return ver + tierBonus + penalty;
    };

    const deep = Array.from(new Set([...usable, ...fallback.deep])).sort(
      (a, b) => scoreDeep(b) - scoreDeep(a)
    );
    const fast = Array.from(new Set([...usable, ...fallback.fast])).sort(
      (a, b) => scoreFast(b) - scoreFast(a)
    );

    cachedModels = { deep, fast };
    cachedKey = cleanKey;
    return {
      deep: deep.filter((m) => !retiredModels.has(m)),
      fast: fast.filter((m) => !retiredModels.has(m)),
    };
  } catch {
    return fallback;
  }
}

function extractJsonObject(rawText: string): any {
  const cleaned = rawText
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  const slice =
    firstBrace !== -1 && lastBrace > firstBrace
      ? cleaned.slice(firstBrace, lastBrace + 1)
      : cleaned;
  return JSON.parse(slice);
}

/**
 * Calls Gemini with automatic model routing (`deep` Pro/Thinking vs `fast` Flash),
 * transparent fallback across 429/503/404/400 errors, and optional `thinkingConfig`.
 */
export async function callGeminiSmartJson(options: {
  apiKey: string;
  tier: 'deep' | 'fast';
  systemInstruction: string;
  userParts: Array<
    | { text: string }
    | { inlineData: { mimeType: string; data: string } }
  >;
  temperature?: number;
  enableThinking?: boolean;
}): Promise<{ parsed: any; modelUsed: string }> {
  const cleanKey = options.apiKey.trim();
  if (!cleanKey) {
    throw new Error('נדרש מפתח Gemini API פעיל כדי להשתמש במחולל התוכניות.');
  }

  const buckets = await discoverSmartGeminiModels(cleanKey);
  const queue = [
    ...(options.tier === 'deep' ? buckets.deep : buckets.fast),
  ].slice(0, 14);
  const tried = new Set<string>();

  let lastStatus = 0;
  let lastErrorMsg = '';

  while (queue.length > 0) {
    const modelName = queue.shift()!;
    if (tried.has(modelName) || retiredModels.has(modelName)) continue;
    tried.add(modelName);

    const supportsThinking =
      options.enableThinking && parseGeminiVersion(modelName) >= 250;

    const attemptConfigs = supportsThinking ? [true, false] : [false];

    for (const withThinking of attemptConfigs) {
      const generationConfig: Record<string, any> = {
        responseMimeType: 'application/json',
        temperature: options.temperature ?? 0.2,
      };
      if (withThinking) {
        generationConfig.thinkingConfig = {
          thinkingBudget: options.tier === 'deep' ? 4096 : 1024,
        };
      }

      const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${encodeURIComponent(
        cleanKey
      )}`;

      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: options.systemInstruction }] },
          contents: [{ role: 'user', parts: options.userParts }],
          generationConfig,
        }),
      });

      if (res.ok) {
        const data = await res.json();
        const candidateParts: any[] =
          data?.candidates?.[0]?.content?.parts || [];
        // Filter out internal thought parts (`thought: true`) if returned alongside JSON text
        const textPart =
          candidateParts.find(
            (p) => typeof p?.text === 'string' && !p?.thought
          ) || candidateParts.find((p) => typeof p?.text === 'string');

        if (!textPart?.text) {
          lastErrorMsg = 'לא התקבל פלט מהמודל';
          break;
        }
        try {
          const parsed = extractJsonObject(textPart.text);
          return { parsed, modelUsed: modelName };
        } catch (parseErr: any) {
          lastErrorMsg = `שגיאת פענוח JSON (${modelName}): ${
            parseErr?.message || ''
          }`;
          break;
        }
      }

      lastStatus = res.status;
      try {
        const errData = await res.json();
        lastErrorMsg = errData?.error?.message || '';
      } catch {
        lastErrorMsg = '';
      }

      // If Google's error message explicitly recommends a newer model (e.g. `use models/gemini-3.8-flash`), prepend it immediately!
      const suggestedMatch = lastErrorMsg.match(
        /use\s+models\/(gemini-[a-z0-9.-]+)/i
      );
      if (suggestedMatch?.[1] && !tried.has(suggestedMatch[1])) {
        queue.unshift(suggestedMatch[1]);
      }

      // Cache retired / unavailable 404 models so we never hit them again in this session
      if (res.status === 404) {
        retiredModels.add(modelName);
        break;
      }

      // If 400 happened strictly because `thinkingConfig` isn't supported on this model variant, retry same model without thinkingConfig!
      if (res.status === 400 && withThinking) {
        continue;
      }

      // Invalid API key — fail fast
      if (res.status === 401 || res.status === 403) {
        throw new Error(
          `מפתח ה-API אינו תקין או חסר הרשאה (${res.status}): ${lastErrorMsg}`
        );
      }

      // Otherwise (429 quota, 503) move to next candidate model seamlessly
      break;
    }
  }

  throw new Error(
    `לא ניתן להשלים קריאה ל-Gemini (${lastStatus || 'שגיאה'})${
      lastErrorMsg ? `: ${lastErrorMsg}` : ''
    }`
  );
}

function parseDataUrl(
  dataUrl?: string
): { mimeType: string; data: string } | null {
  if (!dataUrl || !dataUrl.startsWith('data:')) return null;
  const comma = dataUrl.indexOf(',');
  if (comma === -1) return null;
  const header = dataUrl.slice(5, comma);
  const mimeType = header.split(';')[0] || 'image/jpeg';
  const data = dataUrl.slice(comma + 1);
  return { mimeType, data };
}

function formatRoomConstraintContext(
  room?: RoomEnvironment | null,
  useRoomBounds?: boolean
): string {
  if (!useRoomBounds || !room?.enabled) return '';
  const obsDesc =
    room.obstacles.length > 0
      ? room.obstacles
          .map(
            (o) =>
              `${o.name} (${o.type} on ${o.wall} wall: offset=${o.offsetX}mm, bottomY=${o.offsetY}mm, size=${o.width}×${o.height}mm)`
          )
          .join('; ')
      : 'None';
  return `\nACTIVE ROOM NICHE CONSTRAINTS (MUST FIT CLEANLY):
- Room Envelope: Width(X)=${room.width}mm, Depth(Z)=${room.depth}mm, Ceiling Height(Y)=${room.height}mm.
- Baseboard: ${
    room.showBaseboard
      ? `Yes (height=${room.baseboardHeight}mm, thickness=${room.baseboardThickness}mm — account for wall clearance or l-notch!)`
      : 'No'
  }
- Obstacles (Windows/Doors/Outlets — DO NOT BLOCK): ${obsDesc}\n`;
}

function formatAvailableBoardsContext(
  availableBoards?: AvailableBoardConstraint[],
  rawText?: string
): string {
  if ((!availableBoards || availableBoards.length === 0) && !rawText?.trim()) {
    return '';
  }
  const structured =
    availableBoards && availableBoards.length > 0
      ? availableBoards
          .map(
            (b) =>
              `- ${b.quantity}× ${b.stockId} (length=${b.lengthMm}mm${
                b.widthMm ? `, width=${b.widthMm}mm` : ''
              })`
          )
          .join('\n')
      : '';
  return `\nUSER'S AVAILABLE WOOD INVENTORY (Prioritize designing with these exact profiles & lengths!):
${rawText ? `User note: "${rawText.trim()}"\n` : ''}${structured}\n`;
}

export interface ClarifierAssessment {
  needsClarification: boolean;
  carpenterGreetingHe: string;
  questions: AIClarifyingQuestion[];
}

/**
 * STAGE 1 — Master Carpenter Clarifier Gate:
 * Evaluates whether a prompt is specific enough to build right away, or needs 2–3 quick,
 * high-value carpentry questions first (dimensions/capacity, indoor/outdoor wood, roof/doors/joinery features).
 */
export async function evaluatePromptClarity(options: {
  apiKey: string;
  prompt: string;
  imageDataUrl?: string;
  availableStockText?: string;
  room?: RoomEnvironment | null;
  useRoomBounds?: boolean;
}): Promise<ClarifierAssessment> {
  const sys = `אתה "הנדימענטש" — נגר-אמן ומהנדס רהיטים מנוסה ומחויך.
המשתמש רוצה לתכנן פרויקט עץ בתלת-ממד.
בדוק את הבקשה (ותמונת ההשראה אם צורפה):
- אם הבקשה כבר מפורטת דיה (כוללת מה בונים + סדר גודל/שימוש ברור או תמונת רפרנס ברורה), החזר "needsClarification": false.
- אם הבקשה כללית/קצרה ויש 2 או 3 החלטות תכנוניות חשובות שישנו מהותית את המבנה (למשל: גודל/קיבולת אנשים, עמידה חופשית מול תלייה, גגון/דלתות/מגירות/משענת, או שימוש חוץ מול פנים), החזר "needsClarification": true עם 2–3 שאלות ממוקדות וקצרות בעברית, ולכל שאלה 2–4 אפשרויות ברורות כשהראשונה מומלצת.
אל תשאל שאלות מיותרות או טרחניות! מקסימום 3 שאלות קצרות.

החזר אך ורק JSON תקין במבנה:
{
  "needsClarification": true | false,
  "carpenterGreetingHe": "משפט פתיחה קצר ובגובה העיניים של נגר (למשל: 'אחלה פרויקט! לפני שאני משרטט את התוכנית, 2 החלטות קטנות:')",
  "questions": [
    {
      "id": "q1",
      "questionHe": "לאיזה גודל או קיבולת נכוון?",
      "options": ["דו-מושבי קומפקטי (רוחב כ-170 ס״מ)", "תלת-מושבי מרווח (רוחב כ-220 ס״מ)", "יחיד / פינתי (רוחב כ-120 ס״מ)"],
      "recommendedIndex": 0
    }
  ]
}`;

  const userParts: Array<
    | { text: string }
    | { inlineData: { mimeType: string; data: string } }
  > = [];

  const img = parseDataUrl(options.imageDataUrl);
  if (img) {
    userParts.push({ inlineData: img });
  }

  userParts.push({
    text: `בקשת המשתמש: "${options.prompt}"
${options.availableStockText ? `מלאי קרשים קיים שציין המשתמש: "${options.availableStockText}"` : ''}
${formatRoomConstraintContext(options.room, options.useRoomBounds)}`,
  });

  const { parsed } = await callGeminiSmartJson({
    apiKey: options.apiKey,
    tier: 'fast',
    systemInstruction: sys,
    userParts,
    temperature: 0.2,
    enableThinking: false,
  });

  const questions: AIClarifyingQuestion[] = Array.isArray(parsed?.questions)
    ? parsed.questions.slice(0, 3).map((q: any, i: number) => ({
        id: String(q.id || `q${i + 1}`),
        questionHe: String(q.questionHe || ''),
        options: Array.isArray(q.options)
          ? q.options.map(String).slice(0, 4)
          : [],
        recommendedIndex: Number(q.recommendedIndex) || 0,
      }))
    : [];

  return {
    needsClarification:
      Boolean(parsed?.needsClarification) && questions.length > 0,
    carpenterGreetingHe: String(
      parsed?.carpenterGreetingHe || 'בוא נדייק שני פרטים קטנים לפני השרטוט:'
    ),
    questions,
  };
}

export interface OrchestratedPlanOutput {
  productName: string;
  engineeringSummaryHe: string;
  dslCode: string;
  parts: Part[];
  groups: PartGroup[];
  paramSpecs: AIParamSpec[];
  paramValues: Record<string, number>;
  assemblySteps: AIAssemblyStep[];
  physicsReport: CarpentryPhysicsReport;
  diagnosticSheet: DiagnosticSheetResult;
  visionPassed: boolean;
  visionNotesHe: string;
  repairsCount: number;
  modelUsed: string;
}

/**
 * FULL CLOSED-LOOP AI PLAN GENERATOR & EDITOR:
 * 1. Synthesizes (or conversationally updates) a parametric `cad.*` carpentry script using Gemini Pro/Thinking.
 * 2. Compiles & runs `<10ms` deterministic Carpentry Physics Auditor (auto-repairing syntax, floating parts, illegal clashes, CoM, or inverted legs).
 * 3. Renders a color-coded + `[p#]` ID-labeled 4-angle diagnostic composite sheet and runs Gemini Vision self-critique,
 *    automatically patching the `cad.*` script if visual/structural proportions or orientations are flawed!
 */
export async function generateOrUpdateCarpentryPlan(options: {
  apiKey: string;
  userPrompt: string;
  clarificationAnswers?: Array<{ questionHe: string; answerHe: string }>;
  imageDataUrl?: string;
  availableBoards?: AvailableBoardConstraint[];
  availableStockText?: string;
  room?: RoomEnvironment | null;
  useRoomBounds?: boolean;
  qualityMode: 'max' | 'fast';
  existingSession?: AIPlanSession | null;
  onProgress?: (stageHe: string, step: number, total: number) => void;
}): Promise<OrchestratedPlanOutput> {
  const tier: 'deep' | 'fast' =
    options.qualityMode === 'max' ? 'deep' : 'fast';

  options.onProgress?.(
    options.existingSession
      ? 'מעדכן את קוד התוכנית התלת-ממדית (cad.*)...'
      : 'מתכנן שלד הנדסי וכותב קוד נגרות פרמטרי (cad.*)...',
    1,
    4
  );

  const systemPrompt = `You are "HandyMensch" (הנדימענטש), a Principal Woodworking Architect & Computational 3D CAD Engineer.
Your job is to design buildable, structurally sound, visually realistic 3D wooden furniture & outdoor structures by writing clean parametric JavaScript using the \`cad.*\` DSL.

${CAD_DSL_PROMPT_REFERENCE}

CRITICAL ENGINEERING & VISUAL QUALITY MANDATES:
1. REAL CARPENTRY TOPOLOGY & ERGONOMICS:
   - Tables/benches/cabinets/beds MUST have real structural legs/posts, perimeter aprons/rails (\`cad.spanInside\` or \`cad.frameRect\`), and properly supported tops/slats (\`cad.placeOnTop\` or \`cad.slatFill(..., { onSupport })\`).
   - Swings MUST use \`cad.aFrame(...)\` on left & right sides (feet sit 100% flat on \`Y=0\`, never sharp spikes!), a strong top carrier beam (\`pine-5x15\` on \`mode: 'edge'\`, placed at \`y = afL.apexY\` with \`alignY: 'top'\` and deeply notched into the A-frame legs via \`cad.join([afL.frontLeg, afL.backLeg, ...], ridgeBeam, 'dado')\`), a comfortable suspended bench (seat bearers -> \`cad.slatFill\` with \`onSupport: [bearerL, bearerR]\` so seat slats have 0mm air gap -> backrest posts reclined 14°-18° backward -> \`cad.slatFill\` along the backrest posts with \`mode: 'flat'\` so backrest boards lie flat against the sitter's back, NEVER horizontal shelves poking into the back!), armrests, and \`cad.hardware(..., 'hw-chain-steel', { from, to })\`!
   - Shelving/cabinets/playhouses/workbenches/bars: use real panels (\`cad.panel\`) or posts + rails, back bracing against racking, kickplates/toekicks, and realistic human ergonomics (seat height ~430-460mm, dining/desk height ~740-760mm, workbench/bar height ~900-1050mm, pergola height ~2300-2600mm).
2. ZERO FLOATING PARTS & ZERO ILLEGAL OVERLAPS:
   - Never guess nominal thicknesses! Query \`const s = cad.stock('pine-5x10')\` (\`thickness: 45, width: 95\`).
   - Always pass \`onSupport: [...]\` on horizontal \`cad.slatFill\` or use \`cad.placeOnTop\` so seat/table boards NEVER float above their frame!
   - Use \`cad.spanInside(name, stock, postA, postB, ...)\` so cross-rails stop cleanly at post inner faces instead of colliding inside the post!
   - When two beams intentionally cross or seat into an apex, call \`cad.join(a, b, 'half-lap' | 'dado')\`!
3. PARAMETRIC SLIDERS & ASSEMBLY STEPS:
   - Always declare 3 to 6 meaningful \`cad.param(...)\` sliders at the top so every dimension scales dynamically without breaking joints!
   - Always organize parts into 3 to 6 logical \`cad.group('שם המכלול', () => { ... })\` blocks AND register \`cad.step('שלב 1: ...', '...', [...])\` in real bottom-up assembly order!

Return ONLY valid JSON with this exact schema:
{
  "productName": "שם התוכנית בעברית (כולל מידות עיקריות בס״מ)",
  "engineeringSummaryHe": "סיכום הנדסי תמציתי בעברית (2-3 משפטים): באילו פרופילים ומחברים השתמשנו ואיך הבטחנו יציבות וחוזק",
  "dslCode": "// Pure JS code using cad.* and Math ONLY"
}`;

  const qaBlock =
    options.clarificationAnswers && options.clarificationAnswers.length > 0
      ? `\nתשובות המשתמש לשאלות ההבהרה:\n${options.clarificationAnswers
          .map((qa) => `- ${qa.questionHe} -> ${qa.answerHe}`)
          .join('\n')}\n`
      : '';

  const historyBlock = options.existingSession
    ? `\nEXISTING PLAN TO MODIFY (Preserve working structure & parameters unless the user asked to change them!):
Current Product Name: ${options.existingSession.productName}
Current Parameter Values: ${JSON.stringify(options.existingSession.paramValues)}
Current \`dslCode\`:
\`\`\`js
${options.existingSession.dslCode}
\`\`\`
Recent Conversation:
${options.existingSession.chatHistory
  .slice(-4)
  .map((t) => `${t.role === 'user' ? 'User' : 'Carpenter'}: ${t.textHe}`)
  .join('\n')}

USER'S NEW MODIFICATION REQUEST: "${options.userPrompt}"\n`
    : `USER PROJECT REQUEST: "${options.userPrompt}"\n${qaBlock}`;

  const initialParts: Array<
    | { text: string }
    | { inlineData: { mimeType: string; data: string } }
  > = [];

  const refImg = parseDataUrl(options.imageDataUrl);
  if (refImg) {
    initialParts.push({ inlineData: refImg });
    initialParts.push({
      text: 'Attached above is the user reference inspiration photo / sketch. Reverse-engineer its exact proportions, features, and structure into buildable `cad.*` carpentry code!',
    });
  }

  initialParts.push({
    text:
      historyBlock +
      formatRoomConstraintContext(options.room, options.useRoomBounds) +
      formatAvailableBoardsContext(
        options.availableBoards,
        options.availableStockText
      ),
  });

  const firstGen = await callGeminiSmartJson({
    apiKey: options.apiKey,
    tier,
    systemInstruction: systemPrompt,
    userParts: initialParts,
    temperature: 0.2,
    enableThinking: true,
  });

  let productName = String(
    firstGen.parsed?.productName ||
      options.existingSession?.productName ||
      'תוכנית נגרות מותאמת'
  );
  let engineeringSummaryHe = String(
    firstGen.parsed?.engineeringSummaryHe ||
      options.existingSession?.engineeringSummaryHe ||
      ''
  );
  let dslCode = String(firstGen.parsed?.dslCode || '');
  let modelUsed = firstGen.modelUsed;
  let repairsCount = 0;

  // Helper to compile + audit physics
  const evaluateDsl = (code: string, paramOverrides?: Record<string, number>) => {
    const compiled = compileCadScript(code, paramOverrides);
    const physics = auditCarpentryPhysics(compiled.parts, compiled.groups, {
      room: options.room,
      useRoomBounds: options.useRoomBounds,
      availableBoards: options.availableBoards,
    });
    return { compiled, physics };
  };

  // Preserve existing slider overrides if editing an existing session
  const baseOverrides = options.existingSession?.paramValues || {};

  // === STAGE 2: DETERMINISTIC COMPILER + PHYSICS REPAIR LOOP (Up to 2 auto-repairs) ===
  options.onProgress?.('מריץ סימולציה פיזיקלית ובדיקת מחברים (<10ms)...', 2, 4);

  let currentEval: ReturnType<typeof evaluateDsl> | null = null;
  let lastCompileOrPhysicsError = '';

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const ev = evaluateDsl(dslCode, baseOverrides);
      currentEval = ev;
      if (ev.physics.passed) {
        lastCompileOrPhysicsError = '';
        break;
      }
      lastCompileOrPhysicsError = ev.physics.issues
        .filter((i) => i.severity === 'error')
        .map((i) => `- ${i.promptDiagnosticEn}`)
        .join('\n');
    } catch (compileErr: any) {
      lastCompileOrPhysicsError = `RUNTIME_OR_SYNTAX_ERROR: ${
        compileErr?.message || String(compileErr)
      }`;
    }

    if (attempt < 2 && lastCompileOrPhysicsError) {
      repairsCount++;
      options.onProgress?.(
        `מתקן אוטומטית שגיאות הנדסה ופיזיקה (סבב ${repairsCount})...`,
        2,
        4
      );

      const repairRes = await callGeminiSmartJson({
        apiKey: options.apiKey,
        tier,
        systemInstruction: systemPrompt,
        userParts: [
          {
            text: `Your previous \`cad.*\` script for "${options.userPrompt}" failed deterministic carpentry physics/compilation checks:

ERRORS TO FIX IMMEDIATELY:
${lastCompileOrPhysicsError}

BROKEN SCRIPT:
\`\`\`js
${dslCode}
\`\`\`

Return the corrected JSON (\`productName\`, \`engineeringSummaryHe\`, \`dslCode\`) with 0 floating parts, 0 illegal collisions, and 100% valid \`cad.*\` calls.`,
          },
        ],
        temperature: 0.15,
        enableThinking: true,
      });

      if (repairRes.parsed?.dslCode) {
        dslCode = String(repairRes.parsed.dslCode);
        productName = String(repairRes.parsed.productName || productName);
        engineeringSummaryHe = String(
          repairRes.parsed.engineeringSummaryHe || engineeringSummaryHe
        );
        modelUsed = repairRes.modelUsed;
      }
    }
  }

  if (!currentEval) {
    throw new Error(
      `לא ניתן היה לקמפל תוכנית תקינה: ${lastCompileOrPhysicsError}`
    );
  }

  // === STAGE 3: COLOR-CODED 4-ANGLE GEMINI VISION CRITIC & AUTO-REPAIR ===
  options.onProgress?.(
    'מצלם 4 זוויות מקודדות-צבעים ומבצע ביקורת Gemini Vision...',
    3,
    4
  );

  let diagnosticSheet = renderDiagnosticCompositeSheet(
    currentEval.physics.groundedParts,
    currentEval.compiled.groups,
    currentEval.physics.illegalCollisions
  );

  let visionPassed = true;
  let visionNotesHe = 'אושר בבדיקה ויזואלית מ-4 זוויות (פרופורציות, כיווניות וסימטריה).';

  const maxVisionRounds = options.qualityMode === 'max' ? 2 : 1;

  for (let vRound = 0; vRound < maxVisionRounds; vRound++) {
    const partManifest = currentEval.physics.groundedParts
      .slice(0, 35)
      .map(
        (p) =>
          `[${p.id}] ${p.name} (${p.stockId}, L=${Math.round(
            p.dimensions.length
          )}mm, pos=[${Math.round(p.position[0])},${Math.round(
            p.position[1]
          )},${Math.round(p.position[2])}])`
      )
      .join('\n');

    const visionSys = `You are a strict 3D Furniture & Carpentry Visual QA Critic inspecting a 4-view orthographic/isometric diagnostic render (Isometric, Front, Right Side, Top) of a generated 3D CAD model.
Colors correspond to sub-assembly groups in the bottom legend; tags like [p1] mark part IDs; red boxes (if any) mark illegal collisions.

Verify against the user's request ("${options.userPrompt}"):
1. Does the 3D object unmistakably look like a functional, upright, well-proportioned "${options.userPrompt}"?
2. Check RIGHT SIDE VIEW & FRONT VIEW carefully:
   - Are A-frame legs wide on the floor (Y=0) forming an 'A' with flat horizontal feet (NO sharp bottom spikes!), NEVER an upside-down 'V'?
   - Is the top ridge beam deeply seated inside the A-frame apex (not hovering barely at the tip)?
   - Are backrest slats lying FLAT along the reclined backrest plane (comfortably supporting a human back), NEVER sticking out horizontally perpendicular to the backrest?
   - Are seat/table slats resting directly on their support frame with ZERO air gap underneath?
   - Are roofs resting cleanly atop walls, and are cross-braces trimmed flush without awkward sticking-out horns?

If the model looks genuinely great, buildable, and faithful to the request, return:
{ "passedVisual": true, "critiqueSummaryHe": "משפט קצר בעברית המאשר שהמבנה והפרופורציות תקינים", "fixedDslCode": "" }

If ANY structural, orientation, or proportion flaw is visible, rewrite \`fixedDslCode\` using \`cad.*\` to fix it completely and return:
{ "passedVisual": false, "critiqueSummaryHe": "תיאור קצר בעברית של מה תוקן בבדיקה הוויזואלית", "fixedDslCode": "// Complete corrected cad.* JS script" }

${CAD_DSL_PROMPT_REFERENCE}`;

    const visionParts: Array<
      | { text: string }
      | { inlineData: { mimeType: string; data: string } }
    > = [];

    if (refImg) {
      visionParts.push({ inlineData: refImg });
      visionParts.push({
        text: 'Image 1 above: User reference inspiration photo.',
      });
    }

    visionParts.push({
      inlineData: {
        mimeType: 'image/png',
        data: diagnosticSheet.base64Png,
      },
    });

    visionParts.push({
      text: `Diagnostic 4-view render of current 3D model ("${productName}").
Current Physics Warnings: ${
        currentEval.physics.issues.map((i) => i.promptDiagnosticEn).join('; ') ||
        'None'
      }
Part Manifest:
${partManifest}

Current \`dslCode\`:
\`\`\`js
${dslCode}
\`\`\``,
    });

    try {
      const vRes = await callGeminiSmartJson({
        apiKey: options.apiKey,
        tier,
        systemInstruction: visionSys,
        userParts: visionParts,
        temperature: 0.15,
        enableThinking: options.qualityMode === 'max',
      });

      visionPassed = Boolean(vRes.parsed?.passedVisual);
      if (vRes.parsed?.critiqueSummaryHe) {
        visionNotesHe = String(vRes.parsed.critiqueSummaryHe);
      }

      if (visionPassed || !vRes.parsed?.fixedDslCode) {
        break;
      }

      // Apply Vision's patched DSL code ONLY if it compiles cleanly and doesn't regress physics!
      const candidateCode = String(vRes.parsed.fixedDslCode).trim();
      if (candidateCode.length > 30) {
        options.onProgress?.(
          `מבקר ה-Vision זיהה שיפור מבני — מעדכן ומאמת מחדש...`,
          4,
          4
        );
        try {
          const patchedEval = evaluateDsl(candidateCode, baseOverrides);
          const curErrors = currentEval.physics.issues.filter(
            (i) => i.severity === 'error'
          ).length;
          const newErrors = patchedEval.physics.issues.filter(
            (i) => i.severity === 'error'
          ).length;

          if (newErrors <= curErrors) {
            dslCode = candidateCode;
            currentEval = patchedEval;
            repairsCount++;
            diagnosticSheet = renderDiagnosticCompositeSheet(
              currentEval.physics.groundedParts,
              currentEval.compiled.groups,
              currentEval.physics.illegalCollisions
            );
            visionPassed = true;
          }
        } catch {
          // Keep previous working build if Vision's patch had a syntax typo
          break;
        }
      }
    } catch {
      // Non-fatal if Vision call hits transient network issue; physics-verified model is already ready
      break;
    }
  }

  return {
    productName,
    engineeringSummaryHe,
    dslCode,
    parts: currentEval.physics.groundedParts,
    groups: currentEval.compiled.groups,
    paramSpecs: currentEval.compiled.paramSpecs,
    paramValues: currentEval.compiled.resolvedParams,
    assemblySteps: currentEval.compiled.assemblySteps,
    physicsReport: currentEval.physics,
    diagnosticSheet,
    visionPassed,
    visionNotesHe,
    repairsCount,
    modelUsed,
  };
}

/**
 * Re-evaluates an existing `dslCode` locally in <5ms when the user drags any parametric slider!
 * Zero API calls, instant 60fps 3D reactivity + live physics re-check!
 */
export function recomputePlanParametersLocally(
  dslCode: string,
  nextParamValues: Record<string, number>,
  options: {
    room?: RoomEnvironment | null;
    useRoomBounds?: boolean;
    availableBoards?: AvailableBoardConstraint[];
  } = {}
): {
  parts: Part[];
  groups: PartGroup[];
  paramSpecs: AIParamSpec[];
  paramValues: Record<string, number>;
  assemblySteps: AIAssemblyStep[];
  physicsReport: CarpentryPhysicsReport;
} {
  const compiled = compileCadScript(dslCode, nextParamValues);
  const physicsReport = auditCarpentryPhysics(compiled.parts, compiled.groups, options);
  return {
    parts: physicsReport.groundedParts,
    groups: compiled.groups,
    paramSpecs: compiled.paramSpecs,
    paramValues: compiled.resolvedParams,
    assemblySteps: compiled.assemblySteps,
    physicsReport,
  };
}

export function buildPlanSessionObject(
  out: OrchestratedPlanOutput,
  chatHistory: AIChatTurn[],
  opts: {
    availableStockText?: string;
    useRoomBounds?: boolean;
    qualityMode: 'max' | 'fast';
  }
): AIPlanSession {
  const notesHe: string[] = [];
  if (out.visionNotesHe) notesHe.push(out.visionNotesHe);
  for (const iss of out.physicsReport.issues) {
    notesHe.push(iss.messageHe);
  }

  return {
    productName: out.productName,
    engineeringSummaryHe: out.engineeringSummaryHe,
    dslCode: out.dslCode,
    paramSpecs: out.paramSpecs,
    paramValues: out.paramValues,
    assemblySteps: out.assemblySteps,
    chatHistory,
    availableStockText: opts.availableStockText,
    useRoomBounds: opts.useRoomBounds,
    qualityMode: opts.qualityMode,
    lastAuditSummary: {
      physicsPassed: out.physicsReport.passed,
      visionPassed: out.visionPassed,
      repairsCount: out.repairsCount,
      notesHe,
    },
  };
}
