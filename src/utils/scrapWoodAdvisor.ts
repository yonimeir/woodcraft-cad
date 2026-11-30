import { getStockById } from '../data/stockLibrary';
import {
  callGeminiSmartJson,
  generateOrUpdateCarpentryPlan,
  OrchestratedPlanOutput,
} from './aiPlanOrchestrator';
import { AvailableBoardConstraint } from './carpentryPhysicsAuditor';

export interface ScrapWoodItem extends AvailableBoardConstraint {
  id: string;
}

export interface ScrapProjectIdea {
  id: string;
  titleHe: string;
  descriptionHe: string;
  buildPromptHe: string;
  estimatedUtilizationPct: number;
  difficultyHe: string;
  partsSummaryHe: string;
}

/**
 * Parses a free-form Hebrew description of leftover wood / available boards into structured `ScrapWoodItem[]`.
 * Example: "4 קורות אורן 5x10 באורך 150 ס״מ, 3 לוחות דק 2.5x10 באורך 120 ס״מ, פלטת בירץ׳ 120 על 80"
 */
export function parseFreeTextScrapInventory(text: string): ScrapWoodItem[] {
  const cleanText = String(text || '').trim();
  if (!cleanText) return [];

  const items: ScrapWoodItem[] = [];
  const clauses = cleanText
    .split(/[,;\n+]|ו-|\sו(?=[\dכפלק])/)
    .map((s) => s.trim())
    .filter(Boolean);

  clauses.forEach((clause, idx) => {
    let stockId = 'pine-5x10';
    if (
      clause.includes('10x10') ||
      clause.includes('10×10') ||
      clause.includes('10*10') ||
      clause.includes('10 על 10')
    ) {
      stockId = 'pine-10x10';
    } else if (
      clause.includes('5x20') ||
      clause.includes('5×20') ||
      clause.includes('5*20')
    ) {
      stockId = 'pine-5x20';
    } else if (
      clause.includes('5x15') ||
      clause.includes('5×15') ||
      clause.includes('5*15') ||
      clause.includes('5 על 15')
    ) {
      stockId = 'pine-5x15';
    } else if (
      clause.includes('5x5') ||
      clause.includes('5×5') ||
      clause.includes('5*5') ||
      clause.includes('לאטה')
    ) {
      stockId = 'pine-5x5';
    } else if (
      clause.includes('2.5x10') ||
      clause.includes('2.5×10') ||
      clause.includes('2x10') ||
      clause.includes('2×10') ||
      clause.includes('דק')
    ) {
      stockId = clause.includes('איפאה')
        ? 'ipe-2x14'
        : clause.includes('אלון')
        ? 'oak-2x10'
        : 'pine-2.5x10';
    } else if (clause.includes('אלון')) {
      stockId = 'oak-5x10';
    } else if (clause.includes('איפאה')) {
      stockId = 'ipe-2x14';
    } else if (clause.includes('בירץ') || clause.includes('ליבנה')) {
      stockId = clause.includes('12')
        ? 'sheet-birch-12'
        : clause.includes('21')
        ? 'sheet-birch-21'
        : 'sheet-birch-17';
    } else if (clause.includes('אוקומה') || clause.includes('סנדוויץ')) {
      stockId = 'sheet-okoume-17';
    } else if (clause.includes('mdf') || clause.includes('MDF')) {
      stockId = 'sheet-mdf-17';
    } else if (clause.includes('בוצ')) {
      stockId = 'sheet-pine-28';
    }

    // Parse quantity at start (e.g. "4 קורות...")
    const qtyMatch = clause.match(/^(\d{1,2})\s*(?:יח|קור|לוח|עמוד|פלט|קרש)/);
    const quantity = qtyMatch ? Math.max(1, parseInt(qtyMatch[1], 10)) : 1;

    // Parse length in meters or cm or mm
    let lengthMm = 1200;
    let widthMm: number | undefined;

    const sheetPair = clause.match(
      /(\d{2,4})\s*(?:על|x|X|×|\*)\s*(\d{2,4})(?!\s*מ"מ)/
    );
    const stock = getStockById(stockId);

    if (stock.category === 'sheet' && sheetPair) {
      let a = parseFloat(sheetPair[1]);
      let b = parseFloat(sheetPair[2]);
      if (a <= 300) a *= 10;
      if (b <= 300) b *= 10;
      lengthMm = Math.min(2440, Math.round(Math.max(a, b)));
      widthMm = Math.min(1220, Math.round(Math.min(a, b)));
    } else {
      const meterMatch = clause.match(/(\d+(?:\.\d+)?)\s*מטר/);
      const cmMatch = clause.match(/(?:אורך\s*)?(\d{2,3}(?:\.\d+)?)\s*ס["״׳']?מ/);
      const mmMatch = clause.match(/(\d{3,4})\s*מ["״׳']?מ/);
      const trailingNum = clause.match(/(?:באורך|אורך)\s*(\d+(?:\.\d+)?)/);

      if (mmMatch) {
        lengthMm = Math.round(parseFloat(mmMatch[1]));
      } else if (meterMatch) {
        lengthMm = Math.round(parseFloat(meterMatch[1]) * 1000);
      } else if (cmMatch) {
        lengthMm = Math.round(parseFloat(cmMatch[1]) * 10);
      } else if (trailingNum) {
        const v = parseFloat(trailingNum[1]);
        lengthMm = v <= 6 ? Math.round(v * 1000) : v <= 480 ? Math.round(v * 10) : Math.round(v);
      }
    }

    items.push({
      id: `scrap-${Date.now().toString(36)}-${idx}`,
      stockId,
      lengthMm: Math.max(150, Math.min(4800, lengthMm)),
      widthMm,
      quantity,
    });
  });

  return items;
}

/**
 * Brainstorms 3 creative, 100% buildable woodworking project ideas tailored strictly
 * to the user's `ScrapWoodItem[]` leftover inventory using Gemini.
 */
export async function suggestProjectsFromScrapAI(options: {
  apiKey: string;
  scrapItems: ScrapWoodItem[];
  userPreferenceHe?: string;
}): Promise<ScrapProjectIdea[]> {
  if (options.scrapItems.length === 0) {
    throw new Error('הוסף לפחות שארית עץ אחת לרשימת המלאי.');
  }

  const invLines = options.scrapItems
    .map((item) => {
      const s = getStockById(item.stockId);
      return `- ${item.quantity}× ${s.name} (${item.stockId}: עובי ${
        s.thickness
      } מ"מ, רוחב ${item.widthMm || s.width} מ"מ, אורך זמין ${item.lengthMm} מ"מ)`;
    })
    .join('\n');

  const sys = `אתה "הנדימענטש" — יועץ נגרות יצירתי ומדויק לניצול שאריות עץ.
בהינתן מלאי שאריות העץ המדויק של המשתמש, הצע בדיוק 3 פרויקטים שימושיים, יפים וברי-ביצוע שניתן לבנות *אך ורק* מתוך השאריות הללו (עם מרווח ניסור של 4 מ"מ לחיתוך, ללא חריגה מהאורכים הזמינים!).
גווֵן בין רמות קושי וסוגי מוצרים (למשל: ריהוט פנים/חוץ, אחסון, גינה, סדנה או מטבח).

החזר אך ורק JSON תקין במבנה:
{
  "ideas": [
    {
      "id": "idea-1",
      "titleHe": "שם הפרויקט (כולל מידות משוערות בס״מ)",
      "descriptionHe": "תיאור קצר ומשכנע של המוצר ואיך הוא מנצל חכם את הקרשים",
      "buildPromptHe": "הנחיית בנייה הנדסית מפורטת למחולל ה-3D שלנו כולל מידות ופרופילים מדויקים מהמלאי",
      "estimatedUtilizationPct": 86,
      "difficultyHe": "קל (כשעה עבודה)",
      "partsSummaryHe": "פירוט קצר אילו חתיכות נחתכות מכל שארית"
    }
  ]
}`;

  const { parsed } = await callGeminiSmartJson({
    apiKey: options.apiKey,
    tier: 'fast',
    systemInstruction: sys,
    userParts: [
      {
        text: `מלאי שאריות העץ של המשתמש:\n${invLines}\n${
          options.userPreferenceHe?.trim()
            ? `\nהעדפה או כיוון מהמשתמש: "${options.userPreferenceHe.trim()}"`
            : ''
        }`,
      },
    ],
    thinkingLevel: 'medium',
    jsonSchema: {
      type: 'object',
      properties: {
        ideas: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              titleHe: { type: 'string' },
              descriptionHe: { type: 'string' },
              buildPromptHe: { type: 'string' },
              estimatedUtilizationPct: { type: 'number' },
              difficultyHe: { type: 'string' },
              partsSummaryHe: { type: 'string' },
            },
            required: [
              'id',
              'titleHe',
              'descriptionHe',
              'buildPromptHe',
              'estimatedUtilizationPct',
              'difficultyHe',
              'partsSummaryHe',
            ],
          },
        },
      },
      required: ['ideas'],
    },
  });

  const list: any[] = Array.isArray(parsed?.ideas) ? parsed.ideas : [];
  return list.slice(0, 3).map((raw, idx) => ({
    id: String(raw.id || `idea-${idx + 1}`),
    titleHe: String(raw.titleHe || `רעיון פרויקט #${idx + 1}`),
    descriptionHe: String(raw.descriptionHe || ''),
    buildPromptHe: String(raw.buildPromptHe || raw.titleHe || ''),
    estimatedUtilizationPct: Math.max(
      35,
      Math.min(99, Number(raw.estimatedUtilizationPct) || 80)
    ),
    difficultyHe: String(raw.difficultyHe || 'בינוני'),
    partsSummaryHe: String(raw.partsSummaryHe || ''),
  }));
}

/**
 * Builds a complete, physics- & Vision-verified 3D plan strictly constrained to the user's `ScrapWoodItem[]`.
 */
export async function buildScrapProject3D(options: {
  apiKey: string;
  ideaPromptHe: string;
  scrapItems: ScrapWoodItem[];
  qualityMode: 'max' | 'fast';
  onProgress?: (stageHe: string, step: number, total: number) => void;
}): Promise<OrchestratedPlanOutput> {
  return generateOrUpdateCarpentryPlan({
    apiKey: options.apiKey,
    userPrompt: `${options.ideaPromptHe}\nחשוב: תכנן את המידות וחלוקת החלקים כך שכל קורות העץ יילקחו מתוך מלאי השאריות הזמין של המשתמש ללא חריגה!`,
    availableBoards: options.scrapItems,
    qualityMode: options.qualityMode,
    onProgress: options.onProgress,
  });
}
