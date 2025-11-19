import { useState, useEffect, useRef } from "react";
import { useNavigate, useLocation } from "react-router-dom";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  BookOpen,
  Star,
  PlayCircle,
  Plus,
  CreditCard,
  GraduationCap,
  Code,
  Monitor,
  Brain,
  Target,
  Palette,
  Heart,
  Calculator,
  Users,
  Globe,
  Camera,
  Gavel,
  Lock,
} from "lucide-react";
import { apiFetch, apiFetchWithTimeout, apiUrl } from "@/lib/api";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { toast } from "@/hooks/use-toast";
import InlineToast from "@/components/ui/InlineToast";
import { setLastAnsweredQuestion } from "@/lib/lastAnsweredQuestion";
import { followUpEventBus } from '@/lib/followUpEventBus';

interface Milestone {
  id?: string;
  topic?: string;
  objective?: string;
  week?: number;
  [key: string]: any;
}

interface Course {
  id: string;
  title: string;
  description: string;
  faculty: string;
  level: "Beginner" | "Intermediate" | "Advanced";
  duration: string;
  rating: number;
  progress?: number;
  icon: any;
  color: string;
  price: number;
  university: string;
  milestones?: Milestone[];
  locked?: boolean;
}

const milestoneDetailCache = new Map<string, { ts: number; detail: any }>();
const MILESTONE_CACHE_TTL = 1000 * 60 * 5; // 5 minutes

// Safely extract a human-readable message from API/AI response objects. Returns null when no suitable text found.
const extractMessage = (obj: any): string | null => {
  try {
    if (!obj) return null;
    // Prefer explicit aiQuestion tokens if present
    const aiQ =
      obj?.aiQuestion ??
      obj?.AIQuestion ??
      obj?.AIquestion ??
      obj?.ai_question ??
      (obj?.answer &&
        (obj.answer.aiQuestion ??
          obj.answer.AIQuestion ??
          obj.answer.ai_question));
    if (aiQ && typeof aiQ === "string" && aiQ.trim().length) {
      // strip surrounding quotes if present
      let s = aiQ.trim();
      if (
        (s.startsWith("'") && s.endsWith("'")) ||
        (s.startsWith('"') && s.endsWith('"'))
      ) {
        s = s.slice(1, -1).trim();
      }
      return s || null;
    }

    const fields = [
      "message",
      "error",
      "aiTask",
      "ai_task",
      "aiTaskText",
      "task",
      "prompt",
      "question",
      "questionText",
      "followUpQuestion",
      "follow_up_question",
      "followupQuestion",
      "text",
      "answer",
      "Answer",
    ];
    for (const f of fields) {
      try {
        const v = obj?.[f];
        if (v && typeof v === "string" && v.trim().length) {
          const s = v.trim();
          // avoid returning giant JSON blobs
          if (s.startsWith("{") || s.startsWith("[")) continue;
          return s;
        }
        // sometimes answer is an object containing aiTask
        if (v && typeof v === "object") {
          const nested =
            v.aiQuestion ??
            v.aiTask ??
            v.task ??
            v.prompt ??
            v.question ??
            v.message ??
            v.error;
          if (nested && typeof nested === "string" && nested.trim().length) {
            const s2 = nested.trim();
            if (
              (s2.startsWith("'") && s2.endsWith("'")) ||
              (s2.startsWith('"') && s2.endsWith('"'))
            ) {
              return s2.slice(1, -1).trim();
            }
            if (s2.startsWith("{") || s2.startsWith("[")) continue;
            return s2;
          }
        }
      } catch (e) {}
    }
    // check common nested containers
    const nested = obj?.data ?? obj?.result ?? obj?.value ?? null;
    if (nested && typeof nested === "string" && nested.trim().length) {
      const s = nested.trim();
      if (s.startsWith("{") || s.startsWith("[")) return null;
      return s;
    }
    if (nested && typeof nested === "object") {
      for (const f of fields.concat(["aiQuestion", "AIQuestion", "followUpQuestion", "follow_up_question", "followupQuestion"])) {
        try {
          const v = nested?.[f];
          if (v && typeof v === "string" && v.trim().length) {
            let s = v.trim();
            if (
              (s.startsWith("'") && s.endsWith("'")) ||
              (s.startsWith('"') && s.endsWith('"'))
            )
              s = s.slice(1, -1).trim();
            if (s.startsWith("{") || s.startsWith("[")) continue;
            return s;
          }
        } catch (e) {}
      }
    }
    return null;
  } catch (e) {
    return null;
  }
};

// Sanitize a message string by extracting concise follow-up tokens when possible.
const sanitizeMessage = (
  msg: string | null | undefined,
  raw?: any,
): string | null => {
  try {
    if (!msg) return null;
    let s = String(msg).trim();
    // if looks like JSON object or contains verbose keys, try to extract aiQuestion from raw
    const looksVerbose =
      s.startsWith("{") ||
      s.includes("conversationId") ||
      s.includes("taskAnswerId") ||
      s.length > 300;
    if (looksVerbose && raw) {
      const em = extractMessage(raw);
      if (em) return em;
      // attempt regex on stringified raw but intentionally ignore internal generator/task identifiers
      // Example: 'follow_up_task_crewai.tasks.generate_task_follow_up' should not be shown to users.
      // Fall through to other extraction methods instead.
      const j = typeof raw === "string" ? raw : JSON.stringify(raw);
    }
    // strip surrounding quotes
    if (
      (s.startsWith("'") && s.endsWith("'")) ||
      (s.startsWith('"') && s.endsWith('"'))
    )
      s = s.slice(1, -1).trim();
    return s || null;
  } catch (e) {
    return msg ? String(msg) : null;
  }
};

// Expose helpers to clear or inspect milestone detail cache from other pages (safe no-op in SSR)

// small delay helper
const _delay = (ms: number) => new Promise((res) => setTimeout(res, ms));

// Poll the backend for the latest follow-up task for a given milestone id. Retries with exponential backoff.
const pollForLatestFollowUp = async (
  _biographyMilestoneId: any | null,
  _dialogMilestoneId?: any,
  _attempts = 0,
  _baseDelay = 0,
) => {
  // Disabled: do not fetch latest AI question via GET. POST response will drive the UI.
  return null;
};
try {
  (window as any).__clearMilestoneCache = (id?: string) => {
    try {
      if (!id) {
        milestoneDetailCache.clear();
        return true;
      }
      return milestoneDetailCache.delete(String(id));
    } catch (e) {
      return false;
    }
  };
  (window as any).__clearMilestoneCacheByTitle = (title?: string) => {
    try {
      if (!title) return false;
      const t = String(title).toLowerCase();
      for (const [k, v] of Array.from(milestoneDetailCache.entries())) {
        try {
          const cand = String(
            (v && v.detail && (v.detail.title || v.detail.topic)) || "",
          ).toLowerCase();
          if (cand && cand.includes(t)) {
            milestoneDetailCache.delete(k);
          }
        } catch (e) {}
      }
      return true;
    } catch (e) {
      return false;
    }
  };
  (window as any).__getMilestoneCacheKeys = () => {
    try {
      return Array.from(milestoneDetailCache.keys());
    } catch (e) {
      return [];
    }
  };
} catch (e) {
  // ignore in non-browser environments
}

const TwinCourses = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const autoOpenedRef = useRef(false);
  const [onlyShowCourseId, setOnlyShowCourseId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedFaculty, setSelectedFaculty] = useState("All Faculties");
  const [showPayment, setShowPayment] = useState(false);
  const [selectedCourse, setSelectedCourse] = useState<Course | null>(null);
  const [paymentMethod, setPaymentMethod] = useState("");

  // Milestone dialog state
  const [showMilestoneDialog, setShowMilestoneDialog] = useState(false);
  const [dialogMilestone, setDialogMilestone] = useState<Milestone | null>(
    null,
  );
  const [dialogResponse, setDialogResponse] = useState("");
  const dialogResponseRef = useRef<HTMLTextAreaElement | null>(null);
  const [dialogLoading, setDialogLoading] = useState(false);
  const [lastSubmitRaw, setLastSubmitRaw] = useState<any | null>(null);
  const [showDebugJson, setShowDebugJson] = useState(false);
  const [dialogDetailLoading, setDialogDetailLoading] = useState(false);
  const [inlineToastVisible, setInlineToastVisible] = useState(false);
  const [inlineToastMessage, setInlineToastMessage] = useState<string>("");
  const inlineToastTimerRef = useRef<number | null>(null);
  const showInlineToast = (msg: string) => {
    try {
      if (inlineToastTimerRef.current) {
        clearTimeout(inlineToastTimerRef.current);
        inlineToastTimerRef.current = null;
      }
      setInlineToastMessage(msg);
      setInlineToastVisible(true);
      inlineToastTimerRef.current = window.setTimeout(() => {
        try {
          setInlineToastVisible(false);
        } catch (e) {}
        inlineToastTimerRef.current = null;
      }, 10000);
    } catch (e) {
      console.debug("showInlineToast failed", e);
    }
  };

  const [lastFollowUp, setLastFollowUp] = useState<any | null>(null);
  // Message to display under the Seed task in the dialog (AI response or server error)
  const [dialogMessage, setDialogMessage] = useState<string | null>(null);
  // Local queue for follow-up submissions while external mechanism is disabled
  const [localFollowUpQueue, setLocalFollowUpQueue] = useState<any[]>([]);
  // Track if we're waiting for the final AI question after detecting a placeholder
  const waitingForFinalAiQuestionRef = useRef<Map<string, { startTime: number; timeoutId: NodeJS.Timeout }>>(new Map());

  // Listen for server-sent follow-up via SignalR (followUpEventBus)
  useEffect(() => {
    const handler = (ev: Event) => {
      try {
        const ce = ev as CustomEvent<any>;
        const d = ce.detail;

        console.log('TwinCourses: followUpQuestion event received', {
          hasDetail: !!d,
          aiQuestion: d?.aiQuestion ? d.aiQuestion.substring(0, 80) : 'empty',
          biographyMilestoneId: d?.biographyMilestoneId,
          detailKeys: Object.keys(d || {}),
          currentDialogMilestoneId: dialogMilestone?.id,
        });

        if (!d || !d.aiQuestion) {
          console.warn('TwinCourses: followUpQuestion event missing detail or aiQuestion', d);
          return;
        }

        const milestoneIdStr = String(d.biographyMilestoneId || '');
        const currentMilestoneIdStr = String(dialogMilestone?.id || '');

        if (milestoneIdStr !== currentMilestoneIdStr) {
          console.log('TwinCourses: followUpQuestion milestone mismatch, ignoring', {
            eventMilestoneId: milestoneIdStr,
            currentMilestoneId: currentMilestoneIdStr,
          });
          return;
        }

        const replacementRaw = String(d.aiQuestion).trim();
        console.log('TwinCourses: Processing follow-up question for current milestone', {
          questionPreview: replacementRaw.substring(0, 100),
          questionLength: replacementRaw.length,
        });
        try {
          // Detect internal generator tokens. If present, backend should push the final persisted aiQuestion.
          const isInternalGenerator = (s: string) => {
            if (!s) return false;
            // Match various placeholder/task token patterns
            return /follow_up_task|generate_task_follow_up|crewai|tasks\.generate|generate_task|^follow_up_|^task_|\.tasks\.|_task_|__generator__|^[a-z_]*task[a-z_]*$/.test(s);
          };

          if (isInternalGenerator(replacementRaw)) {
            // Server sent a placeholder token — inform the user the follow-up is queued and await server push of the final text
            const waitKey = milestoneIdStr;
            if (!waitingForFinalAiQuestionRef.current.has(waitKey)) {
              try { setDialogMessage('Follow-up is being generated — it will appear here when ready.'); } catch (e) {}
              try { toast({ title: 'Follow-up queued', description: 'Awaiting AI generation on server', duration: 4000 }); } catch (e) {}

              // Set a timeout to clear the waiting state if no final question arrives
              const timeoutId = setTimeout(() => {
                try {
                  setDialogMessage('Generation took longer than expected. Please refresh the page.');
                  try { toast({ title: 'Generation timeout', description: 'Server did not complete follow-up generation', duration: 5000 }); } catch (e) {}
                } catch (e) {}
                waitingForFinalAiQuestionRef.current.delete(waitKey);
              }, 60000); // 60 second timeout

              waitingForFinalAiQuestionRef.current.set(waitKey, { startTime: Date.now(), timeoutId });
            }
            return;
          }

          // Normal case: server provided a real ai question string — apply immediately
          const replacement = replacementRaw;

          // Clear the waiting state for this milestone
          const waitKey = milestoneIdStr;
          const waiting = waitingForFinalAiQuestionRef.current.get(waitKey);
          if (waiting) {
            clearTimeout(waiting.timeoutId);
            waitingForFinalAiQuestionRef.current.delete(waitKey);
          }

          console.log('TwinCourses: Applying follow-up question to milestone', {
            milestoneId: dialogMilestone?.id,
            questionLength: replacement.length,
            question: replacement,
          });

          setDialogMilestone((prev) => (prev ? { ...prev, task: replacement, aiTask: replacement, completed: false, completedAt: undefined } : prev));
          setSelectedCourse((prev) =>
            prev
              ? {
                  ...prev,
                  milestones: (prev.milestones || []).map((m: any) =>
                    String(m.id) === String(dialogMilestone?.id) ? { ...m, task: replacement, aiTask: replacement } : m,
                  ),
                }
              : prev,
          );
          setMilestones((prev) => prev.map((m: any) => (String(m.id) === String(dialogMilestone?.id) ? { ...m, task: replacement, aiTask: replacement } : m)));
          setLastFollowUp({ id: d.id ?? null, biographyMilestoneId: d.biographyMilestoneId ?? null, aiTask: replacement, raw: d.raw ?? null });

          try { setDialogMessage(null); } catch (e) {}
          try { toast({ title: 'Follow-up received', duration: 3000 }); } catch (e) {}
        } catch (e) {
          console.debug('apply follow-up from hub failed', e);
        }
      } catch (e) {
        console.debug('followUpEvent handler error', e);
      }
    };
    followUpEventBus.addEventListener('followUpQuestion', handler as EventListener);
    return () => {
      followUpEventBus.removeEventListener('followUpQuestion', handler as EventListener);
      // Clean up any pending timeouts
      waitingForFinalAiQuestionRef.current.forEach(({ timeoutId }) => {
        clearTimeout(timeoutId);
      });
      waitingForFinalAiQuestionRef.current.clear();
    };
  }, [dialogMilestone?.id]);

  // Submit the dialog response; reused by button click and Enter key
  const submitDialog = async () => {
    if (!dialogMilestone) return;
    if (!dialogResponse.trim()) return;

    const biographyMilestoneId =
      dialogMilestone.id ?? dialogMilestone.milestoneId ?? "";
    const payload: Record<string, any> = {
      biographyMilestoneId:
        (Number.isFinite(Number(biographyMilestoneId)) && Number(biographyMilestoneId) !== 0)
          ? Number(biographyMilestoneId)
          : null,
      conversationId: "3fa85f64-5717-4562-b3fc-2c963f66afa6",
      parentTaskAnswerId: null,
      aiTask: null,
      answer: dialogResponse.trim() || null,
      inference: null,
    };


    try {
      // Optimistic UI: capture and apply user's response immediately so submit feels instant
      const userResponseOptimistic = dialogResponse;
      // Preserve the original task so we can restore it if AI generation is unclear
      const originalTask =
        dialogMilestone?.task ??
        dialogMilestone?.seedTask ??
        dialogMilestone?.question ??
        "";
      try {
        setDialogResponse("");
      } catch (e) {
        console.debug("clear dialog response failed", e);
      }
      // Do NOT overwrite the original seed task. Only mark milestone completed optimistically.
      setDialogMilestone((prev) =>
        prev
          ? { ...prev, completed: true, completedAt: new Date().toISOString() }
          : prev,
      );
      setSelectedCourse((prev) =>
        prev && dialogMilestone
          ? {
              ...prev,
              milestones: (prev.milestones || []).map((m) =>
                String(m.id) === String(dialogMilestone.id)
                  ? { ...m, completed: true }
                  : m,
              ),
            }
          : prev,
      );

      // Fire network request and wait so DB polling reliably runs
      await (async () => {
        setDialogLoading(true);
        try {
          console.debug('Posting to api/biography-milestones/generate-follow-up-task', payload);
          const res = await apiFetch('api/biography-milestones/generate-follow-up-task', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(payload),
          });

          if (!res) {
            try { toast({ title: 'Network error while submitting. Please try again.', duration: 6000 }); } catch (e) {}
            return;
          }

          let data: any = null;
          try { data = await res.json().catch(() => null); } catch (e) { data = null; }

          // IMPORTANT: Scrub POST response of ALL AI question fields. The client will ONLY accept aiQuestion from SignalR.
          // This prevents stale/wrong questions from being displayed if the backend returns them in the POST response.
          let redacted: any = data;
          try {
            if (data && typeof data === 'object') {
              redacted = JSON.parse(JSON.stringify(data));
              // Remove all variants of AI question fields
              delete redacted.aiQuestion;
              delete redacted.ai_question;
              delete redacted.AIQuestion;
              delete redacted.AIquestion;
              delete redacted.followUpQuestion;
              delete redacted.follow_up_question;
              delete redacted.followupQuestion;
              delete redacted['follow-up-question'];
              delete redacted.question;
              // Also remove from nested answer object
              if (redacted.answer && typeof redacted.answer === 'object') {
                delete redacted.answer.aiQuestion;
                delete redacted.answer.ai_question;
                delete redacted.answer.AIQuestion;
                delete redacted.answer.AIquestion;
                delete redacted.answer.followUpQuestion;
                delete redacted.answer.follow_up_question;
                delete redacted.answer.followupQuestion;
                delete redacted.answer['follow-up-question'];
                delete redacted.answer.question;
              }
            }
          } catch (e) {
            console.debug('Failed to redact response', e);
          }

          // Capture redacted response for debugging purposes (show via Debug button)
          try { setLastSubmitRaw(redacted ?? null); } catch (e) {}

          if (!res.ok) {
            const msg = (data && (data.message || data.error)) || `HTTP ${res.status}`;
            try { toast({ title: 'Submission failed', description: String(msg), duration: 6000 }); } catch (e) {}
            return;
          }

          // Success: the backend will generate the follow-up and push it via SignalR to the user ONLY.
          // Do NOT use any aiQuestion from the POST response - wait for SignalR push.
          try { toast({ title: 'Saved — awaiting follow-up (it will appear automatically)', duration: 4000 }); } catch (e) {}
          try { setGenerationTriggeredAt(Date.now()); } catch (e) {}
        } catch (err) {
          console.error('Submit error', err);
          try { toast({ title: 'Error submitting response', duration: 6000 }); } catch (e) {}
        } finally {
          setDialogLoading(false);
        }
        return;
        try {
          console.debug('Posting to api/biography-milestones/task-answers', payload);

          // POST-only short-circuit: do not attempt any GETs or extra processing.
          try {
            let text = "";
            try {
              text = await res.text();
            } catch (e) {
              text = "";
            }
            let data: any = null;
            try {
              data = text ? JSON.parse(text) : null;
            } catch {
              data = text;
            }
            try {
              // Redact any aiQuestion/followUp fields from POST response to keep POST and GET separated
              let sanitized: any = data ?? text ?? { status: res?.status };
              try {
                if (sanitized && typeof sanitized === 'object') {
                  const _copy = JSON.parse(JSON.stringify(sanitized));
                  try { delete _copy.aiQuestion; } catch(e) {}
                  try { delete _copy.ai_question; } catch(e) {}
                  try { delete _copy.followUpQuestion; } catch(e) {}
                  try { delete _copy.follow_up_question; } catch(e) {}
                  try { delete _copy.followupQuestion; } catch(e) {}
                  if (_copy.answer && typeof _copy.answer === 'object') {
                    try { delete _copy.answer.aiQuestion; } catch(e) {}
                    try { delete _copy.answer.ai_question; } catch(e) {}
                    try { delete _copy.answer.followUpQuestion; } catch(e) {}
                    try { delete _copy.answer.follow_up_question; } catch(e) {}
                  }
                  sanitized = _copy;
                }
              } catch (e) {}
            } catch (e) {}
            if (!res.ok) {
              const msg = (data && (data.message || data.error)) || text || `HTTP ${res?.status}`;
              console.warn("Submit failed:", msg);
              alert("Failed to create follow-up task: " + msg);
            } else {
              try {
                toast({ title: "Submitted", duration: 2000 });
              } catch (e) {}
              try { setGenerationTriggeredAt(Date.now()); } catch (e) {}
            }
            // return early to avoid prior complex follow-up logic (GETs, normalization, replacement)
            return;
          } catch (err) {
            console.error("Submit error:", err);
            alert("Network error while creating follow-up task.");
            return;
          }

          let text = "";
          try {
            text = await res.text();
          } catch (e) {
            text = "";
          }
          let data: any = null;
          try {
            data = text ? JSON.parse(text) : null;
          } catch {
            data = text;
          }

          if (!res.ok) {
            const serverMsg = String(
              (data && (data.message || data.error)) ||
                text ||
                `HTTP ${res.status}`,
            ).trim();
            console.warn("Background submit failed: " + serverMsg);
            const lower = serverMsg.toLowerCase();
            // If server explicitly says there's no follow-up, show it in the dialog. Otherwise show the message under the seed task as an error
            if (
              serverMsg &&
              (lower.includes("no follow") ||
                lower.includes("no follow-up") ||
                lower.includes("no next task") ||
                lower.includes("no follow up task"))
            ) {
              try {
                setLastFollowUp({
                  id: null,
                  biographyMilestoneId: biographyMilestoneId,
                  aiTask: serverMsg,
                  createdAt: new Date().toISOString(),
                  raw: data ?? text,
                });
              } catch (e) {}
              try {
                setDialogMessage(sanitizeMessage(serverMsg, data));
              } catch (e) {}
              // background polling disabled — no GET/extra POSTs after submit
            } else {
              try {
                setDialogMessage(
                  sanitizeMessage(serverMsg || `HTTP ${res.status}`, data),
                );
              } catch (e) {
                console.debug("dialog message fail", e);
              }
            }
            // keep optimistic UI; notify user non-blocking
            return;
          }

          // Extract ai question if available
          let answerObj: any = null;
          let aiQuestion: string | undefined;
          const candidates = [
            data,
            data?.data,
            data?.result,
            data?.value,
          ].filter(Boolean);
          for (const c of candidates) {
            if (!c) continue;
            if (c.answer) {
              answerObj = c.answer;
              break;
            }
            if (c.Answer) {
              answerObj = c.Answer;
              break;
            }
            if (
              c.taskAnswerId ||
              c.TaskAnswerId ||
              c.biographyMilestoneId ||
              c.BiographyMilestoneId
            ) {
              answerObj = c;
              break;
            }
            if (c.value && (c.value.answer || c.value.Answer)) {
              answerObj = c.value.answer || c.value.Answer;
              break;
            }
          }
          if (!answerObj && data?.Answer) answerObj = data.Answer;
          if (!answerObj && data?.answer) answerObj = data.answer;
          aiQuestion =
    data?.aiQuestion ??
    data?.['follow-up-question'] ??
    data?.followUpQuestion ??
    (answerObj && typeof answerObj === 'object' ? (answerObj?.aiQuestion ?? answerObj?.['follow-up-question'] ?? answerObj?.followUpQuestion) : undefined) ??
    undefined;

          const created = answerObj ?? data ?? null;
          const normalized = created
            ? {
                id:
                  created?.id ??
                  created?.taskAnswerId ??
                  created?.TaskAnswerId ??
                  null,
                biographyMilestoneId:
                  created?.biographyMilestoneId ??
                  created?.BiographyMilestoneId ??
                  biographyMilestoneId,
                aiTask:
                  (() => {
                    const candidate = aiQuestion ?? created?.aiTask ?? created?.AITask ?? null;
                    if (!candidate) return null;
                    const s = String(candidate).trim();
                    // Treat internal generator/task identifiers like "follow_up_task_crewai.tasks.generate_task_follow_up" as internal and ignore them
                    const isInternal = /(^|\W)follow[_-]up[_-]task[\w\.\-:]*($|\W)/i.test(s) || /^[\w\.\-:]+$/.test(s) && !/\s/.test(s) && /[\.:]/.test(s);
                    if (isInternal) return null;
                    return s;
                  })(),
                answer: created?.answer ?? created?.Answer ?? null,
                inference: created?.inference ?? null,
                conversationId: created?.conversationId ?? null,
                parentTaskAnswerId: created?.parentTaskAnswerId ?? null,
                raw: created,
              }
            : null;

          const aiText = normalized?.aiTask
            ? String(normalized.aiTask).trim()
            : "";
          const ansText = normalized?.answer
            ? String(normalized.answer).trim()
            : "";
          const lowerAi = aiText.toLowerCase();

          // If the AI explicitly indicates there is no follow-up task, surface that message to the UI
          try {
            const serverMsg =
              String(data?.message ?? data?.error ?? "").trim() || "";
            const serverMsgLower = serverMsg.toLowerCase();
            if (
              (aiText &&
                (lowerAi.includes("no follow") ||
                  lowerAi.includes("no follow-up") ||
                  lowerAi.includes("no next task") ||
                  lowerAi.includes("no follow up task"))) ||
              (serverMsgLower &&
                (serverMsgLower.includes("no follow") ||
                  serverMsgLower.includes("no follow-up") ||
                  serverMsgLower.includes("no next task") ||
                  serverMsgLower.includes("no follow up task")))
            ) {
              const display = serverMsg || aiText || "No follow up task";
              try {
                setLastFollowUp({
                  id: null,
                  biographyMilestoneId:
                    normalized?.biographyMilestoneId ?? biographyMilestoneId,
                  aiTask: display,
                  createdAt: new Date().toISOString(),
                  raw: data,
                });
              } catch (e) {}
              try {
                setDialogMessage(sanitizeMessage(display, data));
              } catch (e) {}
              // attempt background DB fetch and replace dialogMessage when found
              return;
            }
          } catch (e) {
            /* ignore detection errors */
          }

          const isUnclear =
            !normalized ||
            !aiText;

          if (isUnclear) {
            // If server provided an explicit message, surface that as the follow-up instead of a transient toast
            const serverMsg = String(
              (data && (data.message || data.error)) || "",
            ).trim();
            if (serverMsg) {
              try {
                setLastFollowUp({
                  id: null,
                  biographyMilestoneId: biographyMilestoneId,
                  aiTask: serverMsg,
                  createdAt: new Date().toISOString(),
                  raw: data,
                });
              } catch (e) {}
              try {
                setDialogMessage(sanitizeMessage(serverMsg, data));
              } catch (e) {}
              // background polling disabled — no GET/extra POSTs after submit
              return;
            }

            // show message under seed task when there's truly no server message
            try {
              setDialogMessage(
                sanitizeMessage(
                  text || "AI returned an unclear response",
                  data,
                ),
              );
            } catch (e) {
              console.debug("dialog message failed", e);
            }

            // restore original task and mark not completed
            try {
              setDialogMilestone((prev) =>
                prev ? { ...prev, task: originalTask, completed: false } : prev,
              );
            } catch (e) {}
            try {
              setSelectedCourse((prev) =>
                prev && dialogMilestone
                  ? {
                      ...prev,
                      milestones: (prev.milestones || []).map((m) =>
                        String(m.id) === String(dialogMilestone.id)
                          ? { ...m, task: originalTask, completed: false }
                          : m,
                      ),
                    }
                  : prev,
              );
            } catch (e) {}

            // background polling disabled — no GET/extra POSTs after submit

            return;
          }

          if (normalized) {
            setLastFollowUp(normalized);
            try {
              const dm = extractMessage(normalized) || null;
              setDialogMessage(sanitizeMessage(dm, normalized?.raw ?? data));
            } catch (e) {}
          }

          // Record that the user answered the dialog's milestone question
          try {
            setLastAnsweredQuestion(
              dialogMilestone?.task ?? dialogMilestone?.question ?? null,
            );
          } catch (e) {}

          // Prefer normalized.aiTask (already filtered for internal tokens), then fallbacks
          const refinedFromNormalized = normalized?.aiTask ?? null;
          const fallbackAnswer = answerObj?.Answer ?? answerObj?.answer ?? null;
          const refined = refinedFromNormalized || aiQuestion || fallbackAnswer || null;

          if (refined) {
            const newTaskText = String(refined);
            // Update with AI-refined task text
            setDialogMilestone((prev) =>
              prev
                ? {
                    ...prev,
                    task: newTaskText,
                    aiTask: newTaskText,
                    completed: true,
                  }
                : prev,
            );
            setSelectedCourse((prev) =>
              prev && dialogMilestone
                ? {
                    ...prev,
                    milestones: (prev.milestones || []).map((m) =>
                      String(m.id) === String(dialogMilestone.id)
                        ? {
                            ...m,
                            task: newTaskText,
                            aiTask: newTaskText,
                            completed: true,
                          }
                        : m,
                    ),
                  }
                : prev,
            );
            try {
              setDialogMessage(sanitizeMessage(newTaskText));
            } catch (e) {}
          } else {
            // Do not overwrite the seed task with internal tokens or empty server responses
            setDialogMilestone((prev) => (prev ? { ...prev, completed: true } : prev));
            setSelectedCourse((prev) =>
              prev && dialogMilestone
                ? {
                    ...prev,
                    milestones: (prev.milestones || []).map((m) =>
                      String(m.id) === String(dialogMilestone.id)
                        ? { ...m, completed: true }
                        : m,
                    ),
                  }
                : prev,
            );
            try {
              // show the user's response as the dialog message if server returned nothing useful
              setDialogMessage(sanitizeMessage(userResponseOptimistic));
            } catch (e) {}
          }
        } catch (err) {
          console.error("Background submit failed", err);
        } finally {
          setDialogLoading(false);
        }
      })();
    } catch (err) {
      console.error("Submit milestone response failed", err);
      alert("Network error while submitting response");
    } finally {
      setDialogLoading(false);
    }
  };

  // Fetch latest follow-up question from server with polling (returns {data, aiText} or null)
  const [fetchingNext, setFetchingNext] = useState(false);
  const [generationTriggeredAt, setGenerationTriggeredAt] = useState<number | null>(null);
  const fetchLatestFollowUpFromServer = async (milestoneId: string | null = null, timeoutMs = 30000, intervalMs = 500) => {
    // Disabled: the backend must push the final persisted aiQuestion via SignalR. Do not perform GET polling from the client.
    console.info('fetchLatestFollowUpFromServer disabled — relying on server push via SignalR only');
    return null;
    if (milestoneId) {
      const q = new URLSearchParams();
      q.set('biographyMilestoneId', String(milestoneId));
      url += (url.includes('?') ? '&' : '?') + q.toString();
    }
    setFetchingNext(true);
    const start = Date.now();
    let attempt = 0;
    while (Date.now() - start < timeoutMs) {
      attempt += 1;
      try {
        // If a generation was recently triggered by our submit, be more aggressive: faster retries and longer max wait
        const recentTrigger = generationTriggeredAt && Date.now() - generationTriggeredAt < 60000;
        const perRequestTimeout = recentTrigger ? 1500 : 2000;
        const attemptUrl = url + (url.includes("?") ? "&" : "?") + "_=" + Date.now() + "&attempt=" + attempt;
        const res =
          typeof apiFetchWithTimeout === "function"
            ? await apiFetchWithTimeout(attemptUrl, { method: "GET", headers: { Accept: "application/json" } }, perRequestTimeout)
            : await apiFetch(attemptUrl, { method: "GET", headers: { Accept: "application/json" } });

        // Handle common failure modes with clear client messages
        if (!res) {
          try { toast({ title: "Network error: no response from server (possible CORS or network issue)", duration: 6000 }); } catch (e) {}
          setFetchingNext(false);
          return null;
        }

        if (res.status === 401 || res.status === 403) {
          try { toast({ title: "Authentication required - please sign in", description: `Server returned ${res.status}`, duration: 6000 }); } catch (e) {}
          setFetchingNext(false);
          return null;
        }

        if (res.status === 0 || res.status === 599) {
          try { toast({ title: "Network or CORS error", description: `Server returned ${res.status}. Check API CORS and network connectivity.`, duration: 8000 }); } catch (e) {}
          setFetchingNext(false);
          return null;
        }

        if (res.status >= 500) {
          try { toast({ title: "Server error", description: `Server returned ${res.status}. Try again later.`, duration: 6000 }); } catch (e) {}
          setFetchingNext(false);
          return null;
        }

        let text = "";
        try { text = await res.text(); } catch (e) { text = ""; }
        let data: any = null;
        try { data = text ? JSON.parse(text) : null; } catch { data = text; }

        // Inspect response rows: scan from last row backwards to find the most recent valid aiQuestion/followUpQuestion
        let candidateRaw: any = null;
        let lastRow: any = null;
        let chosenField: string | null = null;
        try {
          const arraysToCheck = [] as any[];
          if (Array.isArray(data) && data.length) arraysToCheck.push(data);
          if (data && Array.isArray(data.data) && data.data.length) arraysToCheck.push(data.data);
          if (data && Array.isArray(data.result) && data.result.length) arraysToCheck.push(data.result);
          if (data && Array.isArray(data.value) && data.value.length) arraysToCheck.push(data.value);

          const scanRowForCandidate = (row: any) => {
            if (!row || typeof row !== 'object') return null;
            // Accept canonical aiQuestion and follow-up variants
            if (typeof row.aiQuestion === 'string' && row.aiQuestion.trim()) return { val: row.aiQuestion, field: 'aiQuestion' };
            if (typeof row['follow-up-question'] === 'string' && row['follow-up-question'].trim()) return { val: row['follow-up-question'], field: 'follow-up-question' };
            if (typeof row.followUpQuestion === 'string' && row.followUpQuestion.trim()) return { val: row.followUpQuestion, field: 'followUpQuestion' };
            if (typeof row.follow_up_question === 'string' && row.follow_up_question.trim()) return { val: row.follow_up_question, field: 'follow_up_question' };
            if (typeof row.followupQuestion === 'string' && row.followupQuestion.trim()) return { val: row.followupQuestion, field: 'followupQuestion' };
            if (row.answer && typeof row.answer === 'object') {
              if (typeof row.answer.aiQuestion === 'string' && row.answer.aiQuestion.trim()) return { val: row.answer.aiQuestion, field: 'answer.aiQuestion' };
              if (typeof row.answer['follow-up-question'] === 'string' && row.answer['follow-up-question'].trim()) return { val: row.answer['follow-up-question'], field: 'answer.follow-up-question' };
              if (typeof row.answer.followUpQuestion === 'string' && row.answer.followUpQuestion.trim()) return { val: row.answer.followUpQuestion, field: 'answer.followUpQuestion' };
            }
            return null;
          };

          // scan arrays in priority order (native array, data, result, value), from last -> first
          for (const arr of arraysToCheck) {
            for (let i = arr.length - 1; i >= 0; i--) {
              const row = arr[i];
              const found = scanRowForCandidate(row);
              if (found) {
                lastRow = row;
                candidateRaw = found.val;
                chosenField = found.field;
                break;
              }
            }
            if (candidateRaw) break;
          }

          // if nothing in arrays, try top-level canonical aiQuestion or follow-up variants
          if (!candidateRaw && data && typeof data === 'object') {
            if (typeof data.aiQuestion === 'string' && data.aiQuestion.trim()) { candidateRaw = data.aiQuestion; chosenField = 'aiQuestion'; }
            else if (typeof data['follow-up-question'] === 'string' && data['follow-up-question'].trim()) { candidateRaw = data['follow-up-question']; chosenField = 'follow-up-question'; }
            else if (typeof data.followUpQuestion === 'string' && data.followUpQuestion.trim()) { candidateRaw = data.followUpQuestion; chosenField = 'followUpQuestion'; }
            else if (typeof data.follow_up_question === 'string' && data.follow_up_question.trim()) { candidateRaw = data.follow_up_question; chosenField = 'follow_up_question'; }
            else if (data.answer && typeof data.answer === 'object' && typeof data.answer.aiQuestion === 'string' && data.answer.aiQuestion.trim()) { candidateRaw = data.answer.aiQuestion; chosenField = 'answer.aiQuestion'; }
            else if (data.answer && typeof data.answer === 'object' && typeof data.answer['follow-up-question'] === 'string' && data.answer['follow-up-question'].trim()) { candidateRaw = data.answer['follow-up-question']; chosenField = 'answer.follow-up-question'; }
          }
        } catch (e) {
          lastRow = null;
        }

        let aiText: string | null = null;
        if (candidateRaw && typeof candidateRaw === 'string') {
          aiText = candidateRaw.trim();
        } else if (data && typeof data === 'object' && typeof data.aiQuestion === 'string' && data.aiQuestion.trim()) {
          aiText = String(data.aiQuestion).trim();
        } else if (data && typeof data === 'object' && typeof data['follow-up-question'] === 'string' && data['follow-up-question'].trim()) {
          aiText = String(data['follow-up-question']).trim();
        } else if (data && typeof data === 'object' && typeof data.followUpQuestion === 'string' && data.followUpQuestion.trim()) {
          aiText = String(data.followUpQuestion).trim();
        } else if (data && typeof data === 'object' && data.answer && typeof data.answer === 'object' && typeof data.answer.aiQuestion === 'string' && data.answer.aiQuestion.trim()) {
          aiText = String(data.answer.aiQuestion).trim();
        } else if (data && typeof data === 'object' && data.answer && typeof data.answer === 'object' && typeof data.answer['follow-up-question'] === 'string' && data.answer['follow-up-question'].trim()) {
          aiText = String(data.answer['follow-up-question']).trim();
        } else {
          aiText = null;
        }

        // decide if value is internal generator token
        const isInternalGenerator = (s: string) => {
          if (!s) return true;
          if (!/\s/.test(s)) return /follow_up_task|generate_task_follow_up|crewai|tasks\.generate|generate_task/i.test(s);
          return /follow_up_task|generate_task_follow_up|crewai|tasks\.generate|generate_task/i.test(s);
        };

        const accepted = Boolean(aiText && aiText.trim() && !isInternalGenerator(aiText));
        const reason = accepted
          ? 'accepted'
          : aiText
          ? 'filtered: internal generator token or placeholder'
          : 'no candidate';

        // store structured debug info for the latest attempt, include lastRow and rows info
        if (!accepted && aiText) {
          try { console.warn('fetchLatestFollowUpFromServer: filtered candidate', { attempt, chosenField, aiText, reason, lastRow }); } catch(e) {}
        }

        if (accepted && aiText) {
          // Apply to UI: replace current task with AI question
          try {
            if (dialogMilestone) {
              const replacement = String(aiText).trim();

              // Update dialog milestone and course/milestones lists
              setDialogMilestone((prev) => prev ? { ...prev, task: replacement, aiTask: replacement, completed: false, completedAt: undefined } : prev);
              setSelectedCourse((prev) =>
                prev
                  ? {
                      ...prev,
                      milestones: (prev.milestones || []).map((m: any) =>
                        String(m.id) === String(dialogMilestone.id)
                          ? { ...m, task: replacement, aiTask: replacement, completed: false, completedAt: undefined }
                          : m,
                      ),
                    }
                  : prev,
              );
              setMilestones((prev) =>
                prev.map((m: any) =>
                  String(m.id) === String(dialogMilestone.id)
                    ? { ...m, task: replacement, aiTask: replacement, completed: false, completedAt: undefined }
                    : m,
                ),
              );

              // Persist lastFollowUp state for other parts of the UI
              try {
                const normalized = {
                  id: lastRow?.id ?? null,
                  biographyMilestoneId: lastRow?.biographyMilestoneId ?? null,
                  aiTask: replacement,
                  answer: lastRow ?? data ?? null,
                  raw: data,
                };
                setLastFollowUp(normalized);
              } catch (e) {}

              // Show the AI text under the seed task (dialogMessage)
              try {
                // Use sanitized message for display; if sanitize returns same as replacement, show null to avoid duplication
                const dm = sanitizeMessage(replacement, lastRow ?? data);
                if (dm && dm.trim() && dm.trim() !== replacement.trim()) {
                  setDialogMessage(dm);
                } else {
                  setDialogMessage(null);
                }
              } catch (e) {
                try { setDialogMessage(null); } catch (er) {}
              }
            }
          } catch (e) {
            console.debug("apply fetched follow-up failed", e);
          }

          try { setGenerationTriggeredAt(null); } catch(e) {}
          setFetchingNext(false);
          return { data, aiText };
        }
      } catch (e: any) {
        console.debug("poll error", e);
        const msg = (e && e.message) ? String(e.message) : '';
        if (msg && (msg.includes('Failed to fetch') || msg.includes('NetworkError') || msg.includes('TypeError'))) {
          try { toast({ title: 'Network or CORS error while polling', description: 'The browser blocked the request or network failed. Check API CORS and authentication.', duration: 8000 }); } catch (err) {}
          setFetchingNext(false);
          return null;
        }
      }
      // adjust sleep interval when a recent generation was triggered by our submit
      const recentTrigger2 = generationTriggeredAt && Date.now() - generationTriggeredAt < 60000;
      const sleepMs = recentTrigger2 ? Math.max(400, intervalMs) : intervalMs;
      await new Promise((r) => setTimeout(r, sleepMs));
    }
    try { setGenerationTriggeredAt(null); } catch(e) {}
    setFetchingNext(false);
    return null;
  };

  const handleNextTaskClick = async () => {
    try {
      // Follow-up GET/POST has been removed. Inform user and rely on the new mechanism.
      try { toast({ title: "Follow-up feature disabled. Awaiting new follow-up delivery mechanism.", duration: 5000 }); } catch (e) {}
    } catch (e) {
      console.error("handleNextTaskClick error", e);
    } finally {
      try { setFetchingNext(false); } catch (e) {}
    }
  };

  // Fetch milestone detail directly from canonical endpoint with no caching and no fallbacks
  const fetchMilestoneDetail = async (key: string) => {
    const k = String(key);
    if (!k) return null;

    // Return cached value if fresh
    try {
      const cached = milestoneDetailCache.get(k);
      if (cached && Date.now() - cached.ts < MILESTONE_CACHE_TTL) {
        return cached.detail;
      }
    } catch (e) {
      // ignore cache errors
    }

    try {
      const path = `api/biography-milestones/milestones/${encodeURIComponent(k)}`;
      // eslint-disable-next-line @typescript-eslint/ban-ts-comment
      // @ts-ignore
      const res =
        typeof apiFetchWithTimeout === "function"
          ? await apiFetchWithTimeout(path, { method: "GET" }, 30000)
          : await apiFetch(path);
      if (!res || !res.ok) return null;
      let json: any = null;
      try {
        json = await res.json().catch(() => null);
      } catch {
        json = null;
      }
      const obj = json?.data ?? json?.result ?? json?.value ?? json;
      if (!obj) return null;

      const detail = {
        objective:
          obj.objective ??
          obj.description ??
          obj.objectiveText ??
          obj.goal ??
          obj.objectives ??
          undefined,
        task:
          obj.task ??
          obj.seedTask ??
          obj.question ??
          obj.taskDescription ??
          obj.tasks ??
          undefined,
      };

      if (
        !detail.objective &&
        !detail.task &&
        Array.isArray(obj) &&
        obj.length
      ) {
        const first = obj[0];
        const fallback = {
          objective:
            first.objective ??
            first.description ??
            first.objectiveText ??
            first.goal ??
            undefined,
          task:
            first.task ??
            first.seedTask ??
            first.question ??
            first.taskDescription ??
            undefined,
        };
        try {
          milestoneDetailCache.set(k, { ts: Date.now(), detail: fallback });
        } catch (e) {
          /* ignore */
        }
        return fallback;
      }

      const result = detail.objective || detail.task ? detail : null;
      try {
        milestoneDetailCache.set(k, { ts: Date.now(), detail: result });
      } catch (e) {
        /* ignore */
      }
      return result;
    } catch (err) {
      console.debug("fetchMilestoneDetail failed", err);
      return null;
    }
  };

  // Try to fetch biography milestones for a specific course and attach to it
  const fetchAndAttachMilestonesForCourse = async (course: Course) => {
    try {
      const res = await apiFetch("biography-milestones");
      if (!res || !res.ok) return null;
      const bioBody = await res.json().catch(() => null);
      const bioArr: any[] = Array.isArray(bioBody) ? bioBody : [];

      const bioMilestones: any[] = [];
      const bioCourseMap: Record<string, any[]> = {};

      for (const b of bioArr) {
        if (
          b &&
          (Array.isArray(b.milestones) || b.milestoneIds || b.milestoneTitles)
        ) {
          const aid = String(
            b.adultCourseId ??
              b.courseId ??
              (b.adultCourse &&
                (b.adultCourse.id ?? b.adultCourse.adultCourseId)) ??
              "",
          );
          const list = Array.isArray(b.milestones)
            ? b.milestones
            : Array.isArray(b.milestoneTitles)
              ? b.milestoneTitles.map((t: any, i: number) => ({
                  milestoneId: `title-${i}`,
                  title: t,
                }))
              : [];
          bioCourseMap[aid] = (bioCourseMap[aid] || []).concat(
            list.map((m: any) => ({
              id: String(m.milestoneId ?? m.id ?? m._id ?? ""),
              title: m.title ?? m.title ?? m.topic ?? m.name ?? String(m),
              raw: m,
            })),
          );
          continue;
        }
        const mid = String(b.id ?? b.milestoneId ?? b._id ?? "");
        const title = b.title ?? b.topic ?? b.name ?? "";
        const aid =
          b.adultCourseId ??
          b.courseId ??
          (b.adultCourse
            ? (b.adultCourse.id ?? b.adultCourse.adultCourseId)
            : undefined);
        bioMilestones.push({ id: mid, title, adultCourseId: aid, raw: b });
      }

      const candidates = [
        course.adultCourseId,
        course.courseId,
        course.id,
        course.adultCourse &&
          (course.adultCourse.id ?? course.adultCourse.adultCourseId),
      ]
        .filter(Boolean)
        .map((x: any) => String(x));

      let matchedMilestones: any[] = [];
      for (const c of candidates) {
        if (bioCourseMap[String(c)])
          matchedMilestones = matchedMilestones.concat(bioCourseMap[String(c)]);
      }
      if (!matchedMilestones.length) {
        matchedMilestones = bioMilestones
          .filter(
            (b) =>
              b.adultCourseId &&
              candidates.some((c) => String(b.adultCourseId) === String(c)),
          )
          .map((m) => ({ id: m.id, title: m.title, raw: m.raw }));
      }

      const milestones = matchedMilestones.length
        ? matchedMilestones.map((m: any, i: number) => ({
            id: String(m.id ?? m.milestoneId ?? `m-${i}`),
            topic: m.title ?? m.topic ?? m.name ?? m.raw?.title ?? String(m),
            ...m.raw,
          }))
        : null;

      if (milestones && milestones.length) {
        const enriched = { ...course, milestones } as Course;
        setSelectedCourse(enriched);
        setCourses((prev) =>
          prev.map((c) => (c.id === enriched.id ? enriched : c)),
        );
        return enriched;
      }

      return null;
    } catch (err) {
      console.debug("fetchAndAttachMilestonesForCourse failed", err);
      return null;
    }
  };

  const openMilestoneDialog = (module: any) => {
    // Immediately show dialog with available module data for snappy UX (sanitize internal tokens)
    const sanitizeField = (v: any) => {
      try {
        if (!v) return v;
        const s = String(v).trim();
        const isInternal = /(^|\W)follow[_-]up[_-]task[\w\.\-:]*($|\W)/i.test(s) || (/^[\w\.\-:]+$/.test(s) && !/\s/.test(s) && /[\.:]/.test(s));
        return isInternal ? null : s;
      } catch (e) {
        return v;
      }
    };
    const sanitizedModule = { ...module } as any;
    sanitizedModule.task = sanitizeField(module?.task ?? module?.aiTask ?? module?.question ?? module?.prompt ?? null);
    sanitizedModule.aiTask = sanitizeField(module?.aiTask ?? module?.task ?? null);
    setDialogMilestone(sanitizedModule);
    setDialogMessage(null);
    setShowMilestoneDialog(true);
    const id = module.id ?? module.milestoneId ?? module._id ?? null;
    if (!id) return;
    const key = String(id);

    // Fetch details using cached helper for faster loads
    (async () => {
      setDialogDetailLoading(true);
      try {
        const detail = await fetchMilestoneDetail(key);
        if (detail) {
          const sanitizeField = (v: any) => {
            try {
              if (!v) return v;
              const s = String(v).trim();
              const isInternal = /(^|\W)follow[_-]up[_-]task[\w\.\-:]*($|\W)/i.test(s) || (/^[\w\.\-:]+$/.test(s) && !/\s/.test(s) && /[\.:]/.test(s));
              return isInternal ? null : s;
            } catch (e) {
              return v;
            }
          };
          const sanitized = { ...detail } as any;
          sanitized.task = sanitizeField(detail?.task ?? detail?.aiTask ?? detail?.question ?? detail?.prompt ?? null);
          sanitized.aiTask = sanitizeField(detail?.aiTask ?? detail?.task ?? null);
          setDialogMilestone((prev) => ({ ...(prev || {}), ...sanitized }) as Milestone);
        }
      } catch (e) {
        console.debug("fetchMilestoneDetail failed in openMilestoneDialog", e);
      } finally {
        setDialogDetailLoading(false);
      }
    })();
  };

  const faculties = [
    "All Faculties",
    "Technology & Engineering",
    "Business & Management",
    "Arts & Humanities",
    "Health & Medicine",
    "Natural Sciences",
  ];

  // Optimistic placeholder course list shown immediately while backend loads
  const initialCourses: Course[] = [
    {
      id: "business-administration-management",
      title: "Business Administration / Management",
      description: "",
      faculty: "Professional Studies",
      level: "Intermediate",
      duration: "Self-paced",
      rating: 4.5,
      icon: BookOpen,
      color: "from-blue-500 to-cyan-500",
      price: 45,
      university: "Anansi University",
      milestones: [],
    },
    {
      id: "project-management",
      title: "Project Management",
      description: "",
      faculty: "Professional Studies",
      level: "Intermediate",
      duration: "Self-paced",
      rating: 4.5,
      icon: BookOpen,
      color: "from-green-500 to-emerald-500",
      price: 45,
      university: "Anansi University",
      milestones: [],
    },
    {
      id: "human-resource-management",
      title: "Human Resource Management",
      description: "",
      faculty: "Professional Studies",
      level: "Intermediate",
      duration: "Self-paced",
      rating: 4.5,
      icon: BookOpen,
      color: "from-purple-500 to-pink-500",
      price: 45,
      university: "Anansi University",
      milestones: [],
    },
    {
      id: "marketing-advertising",
      title: "Marketing & Advertising",
      description: "",
      faculty: "Professional Studies",
      level: "Intermediate",
      duration: "Self-paced",
      rating: 4.5,
      icon: BookOpen,
      color: "from-orange-500 to-red-500",
      price: 45,
      university: "Anansi University",
      milestones: [],
    },
    {
      id: "entrepreneurship",
      title: "Entrepreneurship",
      description: "",
      faculty: "Professional Studies",
      level: "Intermediate",
      duration: "Self-paced",
      rating: 4.5,
      icon: BookOpen,
      color: "from-indigo-500 to-blue-500",
      price: 45,
      university: "Anansi University",
      milestones: [],
    },
    {
      id: "personality-test-course",
      title: "Personality Test",
      description:
        "A short self-assessment to help your twin learn your personality and preferences.",
      faculty: "Professional Studies",
      level: "Beginner",
      duration: "Self-paced",
      rating: 4.5,
      icon: Brain,
      color: "from-purple-500 to-indigo-500",
      price: 0,
      university: "Anansi University",
      milestones: [],
    },
  ];

  const [courses, setCourses] = useState<Course[]>(initialCourses);
  const [coursesLoading, setCoursesLoading] = useState<boolean>(true);

  useEffect(() => {
    let mounted = true;
    const loadRealCourses = async () => {
      setCoursesLoading(true);
      try {
        // Use timed fetch to fail fast and avoid long blocking
        // eslint-disable-next-line @typescript-eslint/ban-ts-comment
        // @ts-ignore
        const res =
          typeof apiFetchWithTimeout === "function"
            ? await apiFetchWithTimeout("api/courses", {}, 15000)
            : await apiFetch("api/courses");
        if (!res || !res.ok) {
          console.debug(
            "Failed to fetch real courses",
            res ? res.status : "no response",
          );
          // keep optimistic placeholders if backend fails
          return;
        }
        const data = await res.json().catch(() => null);
        if (!Array.isArray(data) || data.length === 0) {
          console.debug("No courses returned from API");
          return;
        }

        // Map all courses and hardcode pricing: $45 for every course except the 21st (index 20) which is free
        const mapped = data.map((item: any, idx: number) => ({
          id: String(item.id ?? item.courseId ?? `remote-${idx}`),
          title:
            item.title || item.name || item.courseName || `Course ${idx + 1}`,
          description: item.description || item.summary || "",
          faculty: item.faculty || item.category || "Professional Studies",
          level:
            item.level === "Intermediate" || item.level === "Advanced"
              ? item.level
              : "Intermediate",
          duration: item.duration || "Self-paced",
          rating: Number(item.rating ?? 4.5),
          progress: item.progress ? Number(item.progress) : undefined,
          icon: (item.icon as any) || BookOpen,
          color: item.color || "from-blue-500 to-blue-600",
          // Prices are hardcoded: all courses $45 except the 21st course which is free
          price: idx === 20 ? 0 : 45,
          university: item.university || "Anansi University",
          // Prefer backend-provided milestones array (each milestone may include id, title/topic, objective, etc.)
          milestones: Array.isArray(item.milestones)
            ? item.milestones.map((m: any) => ({
                id: String(m.id ?? m.milestoneId ?? m._id ?? m),
                topic:
                  m.title ||
                  m.topic ||
                  m.name ||
                  m.objective ||
                  m.description ||
                  String(m.week ?? m),
                ...m,
              }))
            : Array.isArray(item.milestoneTitles)
              ? item.milestoneTitles.map((t: any, i: number) => ({
                  id: `title-${i}`,
                  topic: String(t),
                }))
              : [],
          locked: Boolean(item.locked ?? false),
        }));

        if (!mounted) return;

        // Enrich mapped courses by fetching biography milestones and matching by adultCourseId/courseId
        try {
          const bioRes = await apiFetch("biography-milestones");
          const bioBody = bioRes.ok
            ? await bioRes.json().catch(() => null)
            : null;
          const bioArr: any[] = Array.isArray(bioBody) ? bioBody : [];

          // Two possible shapes from 'biography-milestones' endpoint:
          // 1) Flat list of milestone objects with adultCourseId per milestone
          // 2) Course wrapper objects with adultCourseId and a milestones array (the payload you provided)

          const bioMilestones: any[] = [];
          const bioCourseMap: Record<string, any[]> = {};

          for (const b of bioArr) {
            // Course wrapper shape
            if (
              b &&
              (Array.isArray(b.milestones) ||
                b.milestoneIds ||
                b.milestoneTitles)
            ) {
              const aid = String(
                b.adultCourseId ??
                  b.courseId ??
                  (b.adultCourse &&
                    (b.adultCourse.id ?? b.adultCourse.adultCourseId)) ??
                  "",
              );
              const list = Array.isArray(b.milestones)
                ? b.milestones
                : Array.isArray(b.milestoneTitles)
                  ? b.milestoneTitles.map((t: any, i: number) => ({
                      milestoneId: `title-${i}`,
                      title: t,
                    }))
                  : [];
              bioCourseMap[aid] = (bioCourseMap[aid] || []).concat(
                list.map((m: any) => ({
                  id: String(m.milestoneId ?? m.id ?? m._id ?? ""),
                  title: m.title ?? m.title ?? m.topic ?? m.name ?? String(m),
                  raw: m,
                })),
              );
              continue;
            }

            // Flat milestone shape
            const mid = String(b.id ?? b.milestoneId ?? b._id ?? "");
            const title = b.title ?? b.topic ?? b.name ?? "";
            const aid =
              b.adultCourseId ??
              b.courseId ??
              (b.adultCourse
                ? (b.adultCourse.id ?? b.adultCourse.adultCourseId)
                : undefined);
            bioMilestones.push({ id: mid, title, adultCourseId: aid, raw: b });
          }

          const enrichedMapped = mapped.map((courseItem: any) => {
            const candidates = [
              courseItem.adultCourseId,
              courseItem.courseId,
              courseItem.id,
              courseItem.adultCourse &&
                (courseItem.adultCourse.id ??
                  courseItem.adultCourse.adultCourseId),
            ]
              .filter(Boolean)
              .map((x: any) => String(x));

            // First try course-wrapped milestones
            let matchedMilestones: any[] = [];
            for (const c of candidates) {
              if (bioCourseMap[String(c)]) {
                matchedMilestones = matchedMilestones.concat(
                  bioCourseMap[String(c)],
                );
              }
            }

            // Fallback to flat milestones
            if (!matchedMilestones.length) {
              matchedMilestones = bioMilestones
                .filter(
                  (b) =>
                    b.adultCourseId &&
                    candidates.some(
                      (c) => String(b.adultCourseId) === String(c),
                    ),
                )
                .map((m) => ({ id: m.id, title: m.title, raw: m.raw }));
            }

            const milestones = matchedMilestones.length
              ? matchedMilestones.map((m: any, i: number) => ({
                  id: String(m.id ?? m.milestoneId ?? `m-${i}`),
                  topic:
                    m.title ?? m.topic ?? m.name ?? m.raw?.title ?? String(m),
                  ...m.raw,
                }))
              : Array.isArray(courseItem.milestones)
                ? courseItem.milestones
                : [];

            return { ...courseItem, milestones };
          });

          // Replace placeholder list with the full enriched list from the API
          setCourses(enrichedMapped);

          // Prefetch milestone details for better perceived performance.
          // Stagger and limit concurrency so we don't overwhelm the network or backend.
          try {
            const allPrefetchIds: string[] = [];
            for (const courseItem of enrichedMapped) {
              if (!courseItem?.milestones || !courseItem.milestones.length)
                continue;
              const ids = courseItem.milestones.map((m: any) => String(m.id));
              // prefer first few but also include more for smoother UX
              allPrefetchIds.push(...ids.slice(0, 20));
            }

            const concurrency = 10;
            let idx = 0;
            (async () => {
              const workers: Promise<void>[] = [];
              const runNext = async () => {
                if (idx >= allPrefetchIds.length) return;
                const id = allPrefetchIds[idx++];
                try {
                  await fetchMilestoneDetail(id);
                } catch (e) {
                  /* ignore */
                }
                await new Promise((r) => setTimeout(r, 20)); // reduced throttle for faster prefetch
                return runNext();
              };
              for (let i = 0; i < concurrency; i++) workers.push(runNext());
              await Promise.allSettled(workers);
            })();
          } catch (e) {
            // non-blocking
          }
        } catch (err) {
          console.warn(
            "Failed to enrich courses with biography milestones",
            err,
          );
          // Replace placeholder list with the full mapped list from the API
          setCourses(mapped);
        }
      } catch (err) {
        console.error("Error loading real courses", err);
      } finally {
        setCoursesLoading(false);
      }
    };

    loadRealCourses();
    return () => {
      mounted = false;
    };
  }, []);

  // Auto-open specific course when navigated with state or query param
  useEffect(() => {
    try {
      const s: any = (location && (location as any).state) || null;
      const params = new URLSearchParams(location.search);
      const openId =
        (s && s.openCourseId) ||
        params.get("open") ||
        params.get("openCourseId");
      const openTitle = params.get("openCourseTitle");
      if (!openId && !openTitle) {
        // clear if no openId/title
        setOnlyShowCourseId(null);
        return;
      }
      // If openId present prefer it, otherwise use openTitle (title string)
      setOnlyShowCourseId(String(openId ?? openTitle));
    } catch (e) {
      // ignore
    }
  }, [location]);

  // Filter courses — if onlyShowCourseId is set, show only that course
  const filteredCourses = onlyShowCourseId
    ? courses.filter(
        (c) =>
          String(c.id) === String(onlyShowCourseId) ||
          String(c.title ?? "").toLowerCase() ===
            String(onlyShowCourseId).toLowerCase(),
      )
    : courses.filter((course) => {
        const matchesSearch = course.title
          .toLowerCase()
          .includes(searchQuery.toLowerCase());
        const matchesFaculty =
          selectedFaculty === "All Faculties" ||
          course.faculty === selectedFaculty;
        return matchesSearch && matchesFaculty;
      });

  // If onlyShowCourseId was set but filteredCourses is empty (slow load), show placeholder or initial placeholder
  let displayedCourses = filteredCourses;
  if (onlyShowCourseId) {
    if (!displayedCourses || displayedCourses.length === 0) {
      const placeholder = initialCourses.find(
        (c) => String(c.id) === String(onlyShowCourseId),
      );
      if (placeholder) {
        displayedCourses = [placeholder];
      } else {
        displayedCourses = [
          {
            id: String(onlyShowCourseId),
            title: String(onlyShowCourseId),
            description: "",
            faculty: "Professional Studies",
            level: "Beginner",
            duration: "Self-paced",
            rating: 4.5,
            icon: BookOpen,
            color: "from-gray-500 to-gray-600",
            price: 0,
            university: "Anansi University",
            milestones: [],
          } as Course,
        ];
      }
    }
  }

  const handleEnrollClick = async (course: Course) => {
    // Clear milestone detail cache to avoid serving stale data and speed up opening
    try {
      milestoneDetailCache.clear();
    } catch (e) {
      /* ignore */
    }
    if (course.locked) {
      alert("This course is locked. Complete prerequisite courses to unlock.");
      return;
    }

    // If this is the built-in personality test course, open it immediately without fetching

    // If milestones already present, normalize them then open the payment/detail view
    if (Array.isArray(course.milestones) && course.milestones.length) {
      const normalized = course.milestones.map((m: any, i: number) => ({
        id: String(m.id ?? m.milestoneId ?? m._id ?? i),
        topic:
          m.title ||
          m.topic ||
          m.name ||
          m.objective ||
          m.description ||
          String(m.week ?? i),
        ...m,
      }));
      const enriched = { ...course, milestones: normalized } as Course;
      setSelectedCourse(enriched);
      setShowPayment(true);
      // update course list as well
      setCourses((prev) =>
        prev.map((c) => (c.id === enriched.id ? enriched : c)),
      );
      return;
    }

    // Avoid making network requests for placeholder/local-only courses (ids like 'remote-1')
    if (String(course.id).startsWith("remote-")) {
      setSelectedCourse(course);
      setShowPayment(true);
      return;
    }

    // Avoid network requests if offline or API is known unreachable recently
    try {
      if (
        typeof navigator !== "undefined" &&
        (navigator as any).onLine === false
      ) {
        // offline ������� open view without fetching
        setSelectedCourse(course);
        setShowPayment(true);
        return;
      }

      // If the course has no local milestones, try to enrich it using the shared biography-milestones endpoint (same as loadRealCourses)
      if (
        (!Array.isArray(course.milestones) || course.milestones.length === 0) &&
        !String(course.id).startsWith("remote-")
      ) {
        try {
          const enriched = await fetchAndAttachMilestonesForCourse(course);
          if (enriched) {
            // setSelectedCourse and UI are handled by fetchAndAttachMilestonesForCourse
            return;
          }
        } catch (e) {
          console.debug("fetchAndAttachMilestonesForCourse failed", e);
        }
      }

      // Try to fetch milestones for this course from authoritative endpoints (DB)
      const candidates = [
        `api/courses/${encodeURIComponent(String(course.id))}/milestones`,
        `api/milestones?courseId=${encodeURIComponent(String(course.id))}`,
      ];
      let fetched: any = null;
      for (const url of candidates) {
        try {
          console.debug("Trying candidate URL for milestones", url);
          const res = await apiFetch(url);
          console.debug("Candidate response", url, res && res.status);
          if (!res || !res.ok) continue;
          // Some endpoints return an object wrapper; attempt to parse safely
          let json: any = null;
          try {
            json = await res.json();
          } catch (e) {
            // non-json response, ignore
            continue;
          }
          if (json) {
            fetched = json;
            break;
          }
        } catch (e) {
          console.debug("Candidate fetch threw", url, e);
          // try next candidate
        }
      }

      let milestones: Milestone[] = [];
      if (Array.isArray(fetched)) {
        milestones = fetched.map((m: any, i: number) => ({
          id: String(m.id ?? m.milestoneId ?? m._id ?? i),
          topic:
            m.title ||
            m.topic ||
            m.name ||
            m.objective ||
            m.description ||
            String(m.week ?? i),
          ...m,
        }));
      } else if (fetched && Array.isArray(fetched.milestones)) {
        milestones = fetched.milestones.map((m: any, i: number) => ({
          id: String(m.id ?? m.milestoneId ?? m._id ?? i),
          topic:
            m.title ||
            m.topic ||
            m.name ||
            m.objective ||
            m.description ||
            String(m.week ?? i),
          ...m,
        }));
      } else if (fetched && Array.isArray(fetched.milestoneTitles)) {
        milestones = fetched.milestoneTitles.map((t: any, i: number) => ({
          id: `title-${i}`,
          topic: String(t),
        }));
      }

      let finalMilestones = milestones;
      if (!Array.isArray(finalMilestones) || finalMilestones.length === 0) {
        finalMilestones = [];
      }

      const enriched = { ...course, milestones: finalMilestones } as Course;
      setSelectedCourse(enriched);
      setShowPayment(true);

      // Update course list so UI reflects found milestones
      setCourses((prev) =>
        prev.map((c) => (c.id === enriched.id ? enriched : c)),
      );
    } catch (err) {
      console.error("Failed to fetch milestones for course", course.id, err);
      setSelectedCourse(course);
      setShowPayment(true);
    }
  };

  const handlePayment = () => {
    if (selectedCourse?.price && selectedCourse.price > 0) {
      if (!paymentMethod) {
        alert("Please select a payment method");
        return;
      }
    }
    alert(
      `${selectedCourse?.price && selectedCourse.price > 0 ? "Payment successful! " : ""}Enrolled in ${selectedCourse?.title}`,
    );
    setShowPayment(false);
    setSelectedCourse(null);
    setPaymentMethod("");
  };

  if (showPayment && selectedCourse) {
    return (
      <div className="min-h-screen bg-gray-50 p-4">
        <div className="max-w-2xl mx-auto">
          <Button
            onClick={() => setShowPayment(false)}
            className="mb-4 bg-blue-600 hover:bg-blue-700"
          >
            ← Back to Courses
          </Button>

          <Card>
            <CardContent className="p-6">
              <h1 className="text-lg font-bold mb-4">{selectedCourse.title}</h1>

              {String(selectedCourse.id) === "personality-test-course" && (
                <>
                  <div className="mb-4 p-4 bg-yellow-50 rounded">
                    <div className="text-sm font-semibold mb-1">
                      Start with your personality
                    </div>
                    <div className="text-sm text-gray-700">
                      Your personality is the first step to building a strong
                      living CV, it helps your Twin present your strengths,
                      style, and values to the world. Complete this short
                      assessment to create a powerful, personalized profile
                      employers and collaborators will notice.
                    </div>
                  </div>

                  <Card className="mb-4">
                    <CardContent className="p-4">
                      <div className="text-sm font-semibold mb-2">
                        Why Personality Matters
                      </div>
                      <div className="text-sm text-gray-700 mb-2">
                        Understanding your personality helps your AI Twin
                        surface your unique strengths, tone, and work style,
                        making your Living CV authentic and memorable to
                        employers and collaborators.
                      </div>
                      <div className="flex items-center gap-3">
                        <Button
                          size="sm"
                          className="bg-blue-600 hover:bg-blue-700 text-white"
                          onClick={() => {
                            /* no-op: start assessment */
                          }}
                        >
                          Start Assessment
                        </Button>
                        <Button variant="outline" size="sm" className="text-xs">
                          Learn more
                        </Button>
                      </div>
                    </CardContent>
                  </Card>
                </>
              )}

              {/* Milestones */}
              <div className="mb-6">
                <h3 className="text-sm font-semibold mb-3">Milestones:</h3>

                {/* Sort milestones by week -> milestoneId -> fallback to original order */}
                {(() => {
                  const list = Array.isArray(selectedCourse.milestones)
                    ? selectedCourse.milestones
                    : [];
                  const withIndex = list.map((m: any, i: number) => ({ m, i }));
                  const parseNumber = (v: any) => {
                    if (v == null) return NaN;
                    const n = Number(v);
                    if (!isNaN(n)) return n;
                    const s = String(v).replace(/[^0-9\-]+/g, "");
                    const pn = Number(s);
                    return isNaN(pn) ? NaN : pn;
                  };
                  const compare = (a: any, b: any) => {
                    const aWeek = parseNumber(
                      a.m.week ?? a.m.weekNumber ?? a.m.weekNo ?? a.m.weekIndex,
                    );
                    const bWeek = parseNumber(
                      b.m.week ?? b.m.weekNumber ?? b.m.weekNo ?? b.m.weekIndex,
                    );
                    if (!isNaN(aWeek) || !isNaN(bWeek))
                      return (
                        (isNaN(aWeek) ? Number.POSITIVE_INFINITY : aWeek) -
                        (isNaN(bWeek) ? Number.POSITIVE_INFINITY : bWeek)
                      );
                    const aId = parseNumber(
                      a.m.milestoneId ??
                        a.m.id ??
                        a.m.MilestoneId ??
                        a.m.raw?.milestoneId,
                    );
                    const bId = parseNumber(
                      b.m.milestoneId ??
                        b.m.id ??
                        b.m.MilestoneId ??
                        b.m.raw?.milestoneId,
                    );
                    if (!isNaN(aId) || !isNaN(bId))
                      return (
                        (isNaN(aId) ? Number.POSITIVE_INFINITY : aId) -
                        (isNaN(bId) ? Number.POSITIVE_INFINITY : bId)
                      );
                    return a.i - b.i;
                  };

                  const sorted = withIndex.sort(compare).map((x) => x.m);

                  if (!sorted || sorted.length === 0) {
                    return (
                      <div className="text-sm text-gray-600 p-4 bg-yellow-50 rounded">
                        No milestones found for this course. Please ensure the
                        backend API is available and try again.
                      </div>
                    );
                  }

                  return (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      {sorted.map((module: any, idx: number) => (
                        <div
                          key={String(module.id ?? module.milestoneId ?? idx)}
                          role="button"
                          onClick={() => openMilestoneDialog(module)}
                          onMouseEnter={() => {
                            try {
                              const id =
                                module.id ??
                                module.milestoneId ??
                                module._id ??
                                null;
                              if (id) {
                                void fetchMilestoneDetail(String(id));
                              }
                            } catch (e) {
                              /* ignore */
                            }
                          }}
                          className="p-2 bg-white border rounded shadow-sm flex items-start gap-3 hover:shadow-md transition-transform cursor-pointer"
                          style={{
                            borderLeftWidth: 4,
                            borderLeftStyle: "solid",
                            borderLeftColor: "rgb(var(--logo-teal) / 0.18)",
                            backgroundImage:
                              "linear-gradient(90deg, rgb(var(--gradient-start) / 0.06), rgb(var(--gradient-end) / 0.03))",
                          }}
                        >
                          <div className="min-w-0">
                            <div className="text-xs font-medium font-['Poppins'] truncate text-gray-900">
                              {module.topic ||
                                module.title ||
                                module.name ||
                                module.objective ||
                                "Untitled milestone"}
                            </div>
                            {module.description || module.objective ? (
                              <div className="text-[11px] text-gray-500 font-['Poppins'] truncate">
                                {module.description || module.objective}
                              </div>
                            ) : null}
                          </div>
                        </div>
                      ))}
                    </div>
                  );
                })()}
              </div>

              {/* Pricing */}
              <div className="mb-6 p-4 bg-blue-50 rounded">
                <div className="text-center">
                  <div className="text-xl font-bold text-blue-600">
                    {selectedCourse.price > 0
                      ? `$${selectedCourse.price}`
                      : "Free"}
                  </div>
                  <div className="text-xs text-gray-600">
                    {selectedCourse.duration} • {selectedCourse.university}
                  </div>
                </div>
              </div>

              {/* Payment Methods */}
              {selectedCourse.price > 0 && (
                <div className="mb-6">
                  <label className="block text-sm font-medium mb-2">
                    Payment Method
                  </label>
                  <Select
                    value={paymentMethod}
                    onValueChange={setPaymentMethod}
                  >
                    <SelectTrigger>
                      <SelectValue placeholder="Select payment method" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="credit_card">
                        💳 Credit Card
                      </SelectItem>
                      <SelectItem value="debit_card">����� Debit Card</SelectItem>
                      <SelectItem value="paypal">🔵 PayPal</SelectItem>
                      <SelectItem value="mpesa">📱 M-Pesa</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              )}

              <Button
                onClick={handlePayment}
                className="w-full bg-blue-600 hover:bg-blue-700"
              >
                {selectedCourse.price > 0
                  ? `Pay $${selectedCourse.price}`
                  : "Enroll for free"}
              </Button>
            </CardContent>
          </Card>

          {/* Milestone dialog popup */}
          <Dialog
            open={showMilestoneDialog}
            onOpenChange={(open) => {
              if (!open) {
                setShowMilestoneDialog(false);
                setDialogMilestone(null);
                setDialogResponse("");
              }
            }}
          >
            <DialogContent className="sm:max-w-lg">
              <DialogHeader>
                <DialogTitle className="flex items-center space-x-2">
                  <span>
                    {dialogMilestone?.topic ?? "Milestone"}
                    {dialogDetailLoading ? " — loading…" : ""}
                  </span>
                </DialogTitle>
                <DialogDescription>
                  <span className="text-xs text-muted-foreground">
                    Objective & Seed Task
                  </span>
                </DialogDescription>
              </DialogHeader>

              <div className="relative">
                {inlineToastVisible && (
                  <InlineToast message={inlineToastMessage} blink />
                )}
              </div>

              <div className="p-2">
                <div className="mb-3">
                  <div className="text-[13px] font-semibold">Objective</div>
                  <div className="text-sm text-gray-700 font-['Poppins']">
                    {dialogMilestone?.objective ??
                      dialogMilestone?.description ??
                      "No objective provided."}
                  </div>
                </div>
                <div className="mb-3">
                  <div className="text-[13px] font-semibold">Seed task</div>
                  <div className="text-sm text-gray-700 mb-2 font-['Poppins']">
                    {dialogMilestone?.task ??
                      dialogMilestone?.seedTask ??
                      dialogMilestone?.question ??
                      "No seed task provided."}
                  </div>
                  <div className="relative">
                    {dialogMessage &&
                      (() => {
                        const seedText = String(
                          dialogMilestone?.task ??
                            dialogMilestone?.seedTask ??
                            dialogMilestone?.question ??
                            "",
                        ).trim();
                        const dm = String(dialogMessage || "").trim();
                        if (!dm) return null;
                        // Avoid showing duplicate message if it exactly matches the seed task
                        if (seedText && dm === seedText) return null;
                        return (
                          <div className="mb-2 text-[12px] text-muted-foreground">
                            <span className="font-medium text-[10px] sm:text-xs">
                              {dm}
                            </span>
                          </div>
                        );
                      })()}
                    <textarea
                      ref={dialogResponseRef}
                      value={dialogResponse}
                      onChange={(e) => setDialogResponse(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.shiftKey) {
                          e.preventDefault();
                          if (!dialogLoading && dialogResponse.trim())
                            submitDialog();
                        }
                      }}
                      className="w-full p-2 border rounded text-sm"
                      placeholder="Type your response here"
                      rows={4}
                    />
                  </div>
                </div>

                <div className="mt-3">

                  <div className="flex justify-end gap-2">
                    <Button
                      variant="ghost"
                      onClick={() => {
                        setShowMilestoneDialog(false);
                        setDialogMilestone(null);
                        setDialogResponse("");
                      }}
                    >
                      Cancel
                    </Button>
                    <Button
                      variant="outline"
                      onClick={() => setShowDebugJson((s) => !s)}
                    >
                      {showDebugJson ? "Hide Debug" : "Debug"}
                    </Button>
                    <Button
                      onClick={() => submitDialog()}
                      disabled={dialogLoading || !dialogResponse.trim()}
                    >
                      {dialogLoading ? "Submitting..." : "Submit"}
                    </Button>
                  </div>

                  {showDebugJson && (
                    <div className="mt-3">
                      <Card>
                        <CardContent>
                          <pre className="text-xs whitespace-pre-wrap max-h-64 overflow-auto">{lastSubmitRaw ? JSON.stringify(lastSubmitRaw, null, 2) : 'No submit data available'}</pre>
                        </CardContent>
                      </Card>
                    </div>
                  )}

                </div>
              </div>
            </DialogContent>
          </Dialog>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gray-50 p-4">
      <div className="max-w-6xl mx-auto">
        {/* Header (hidden when focusing on a single course) */}
        {!onlyShowCourseId && (
          <div className="mb-6">
            <h1 className="text-xl font-bold mb-2">Courses</h1>
            <p className="text-sm text-gray-600">
              Choose from our curated course catalog
            </p>
          </div>
        )}

        {!onlyShowCourseId && (
          <div className="flex gap-4 mb-6">
            <Input
              placeholder="Search courses..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="flex-1"
            />
            <Select value={selectedFaculty} onValueChange={setSelectedFaculty}>
              <SelectTrigger className="w-64">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {faculties.map((faculty) => (
                  <SelectItem key={faculty} value={faculty}>
                    {faculty}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}

        {/* Course Grid */}
        {onlyShowCourseId ? (
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            {coursesLoading ? (
              <div className="col-span-1">
                <Card className="animate-pulse">
                  <CardContent className="p-6">
                    <div className="h-6 bg-gray-200 rounded w-3/4 mb-3" />
                    <div className="h-3 bg-gray-200 rounded w-1/2 mb-6" />
                    <div className="h-40 bg-gray-100 rounded mb-4" />
                    <div className="h-8 bg-gray-200 rounded w-full" />
                  </CardContent>
                </Card>
              </div>
            ) : (
              <>
                {displayedCourses.map((course) => {
                  const Icon = course.icon;
                  return (
                    <div key={course.id} className="col-span-1 mt-3 lg:mt-4">
                      <Card
                        id={`course-card-${course.id}`}
                        className="hover:shadow-lg"
                      >
                        <CardContent className="p-6">
                          {/* Course Header */}
                          <div className="flex items-start gap-3 mb-4">
                            <div
                              className={`w-12 h-12 rounded-lg bg-gradient-to-br ${course.color} flex items-center justify-center`}
                            >
                              <Icon className="h-6 w-6 text-white" />
                            </div>
                            <div className="flex-1">
                              <h3 className="font-semibold text-sm mb-1">
                                {course.title}
                              </h3>
                              <p className="text-xs text-gray-600 mb-2">
                                {course.description}
                              </p>
                            </div>
                          </div>

                          {/* University */}
                          <div className="flex items-center gap-2 mb-3">
                            <GraduationCap className="h-4 w-4 text-blue-600" />
                            <span className="text-xs text-blue-600 font-medium">
                              {course.university}
                            </span>
                          </div>

                          {/* Course Info */}
                          <div className="flex items-center justify-between mb-4">
                            <span className="text-xs text-gray-600">
                              {course.duration}
                            </span>
                            <div className="flex items-center gap-1">
                              <Star className="h-4 w-4 fill-yellow-400 text-yellow-400" />
                              <span className="text-xs">{course.rating}</span>
                            </div>
                          </div>

                          {/* Progress (if enrolled) */}
                          {course.progress && (
                            <div className="mb-4">
                              <div className="flex justify-between text-xs mb-1">
                                <span>Progress</span>
                                <span>{course.progress}%</span>
                              </div>
                              <div className="w-full bg-gray-200 rounded-full h-2">
                                <div
                                  className="bg-blue-500 h-2 rounded-full"
                                  style={{ width: `${course.progress}%` }}
                                />
                              </div>
                            </div>
                          )}

                          {/* Price */}
                          <div className="text-center mb-4">
                            <div className="text-xl font-bold text-blue-600">
                              {course.price > 0 ? `$${course.price}` : "Free"}
                            </div>
                          </div>

                          {/* Action Button */}
                          <Button
                            onClick={() => {
                              if (course.locked) {
                                alert(
                                  "This course is locked. Complete prerequisite courses to unlock.",
                                );
                                return;
                              }
                              // Fast immediate open for the built-in Personality Test course to improve perceived load time
                              if (
                                String(course.id) ===
                                  "personality-test-course" ||
                                String(course.title).toLowerCase() ===
                                  "personality test"
                              ) {
                                try {
                                  milestoneDetailCache.clear();
                                } catch (e) {
                                  /* ignore */
                                }
                                setSelectedCourse(course);
                                setShowPayment(true);
                              } else {
                                course.progress
                                  ? navigate(
                                      `/train-your-twin-app/courses/${course.id}`,
                                    )
                                  : handleEnrollClick(course);
                              }
                            }}
                            className={`w-full text-xs ${
                              course.locked
                                ? "bg-gray-400 hover:bg-gray-500 cursor-not-allowed"
                                : course.progress
                                  ? "bg-green-600 hover:bg-green-700"
                                  : "bg-blue-600 hover:bg-blue-700"
                            }`}
                            disabled={course.locked}
                          >
                            {course.locked ? (
                              <>
                                <Lock className="h-4 w-4 mr-2" />
                                Locked
                              </>
                            ) : course.progress ? (
                              <>
                                <PlayCircle className="h-4 w-4 mr-2" />
                                Continue
                              </>
                            ) : (
                              <>
                                <Plus className="h-4 w-4 mr-2" />
                                Add Skill
                              </>
                            )}
                          </Button>
                        </CardContent>
                      </Card>
                    </div>
                  );
                })}

                {/* Right side cards */}
                <div className="lg:col-span-2 space-y-3">
                  <Card className="bg-white/60 dark:bg-slate-900/40 border border-logo-teal/10">
                    <CardContent className="p-3">
                      <div className="text-xs font-semibold mb-1 text-logo-teal">
                        Why Personality Matters
                      </div>
                      <div className="text-xs text-gray-700">
                        Understanding your personality helps your AI Twin
                        surface your unique strengths, tone, and work style,
                        making your Living CV authentic and memorable to
                        employers and collaborators.
                      </div>
                    </CardContent>
                  </Card>

                  <Card className="bg-white/60 dark:bg-slate-900/40 border border-logo-blue/10">
                    <CardContent className="p-3">
                      <div className="text-xs font-semibold mb-1 text-logo-blue">
                        What You'll Get
                      </div>
                      <ul className="text-xs text-gray-700 list-disc ml-4 space-y-1">
                        <li>
                          Personalized profile that highlights your strengths
                        </li>
                        <li>
                          Tailored prompts to help your Twin respond like you
                        </li>
                        <li>
                          Living CV snippets that update as you teach your Twin
                        </li>
                      </ul>
                    </CardContent>
                  </Card>

                  <Card className="bg-white/60 dark:bg-slate-900/40 border border-ai-accent/10">
                    <CardContent className="p-3">
                      <div className="text-xs font-semibold mb-1 text-ai-accent">
                        Quick Tips
                      </div>
                      <div className="text-xs text-gray-700">
                        Share short, specific memories and achievements, they
                        help your Twin form richer, job-ready responses faster.
                      </div>
                    </CardContent>
                  </Card>
                </div>
              </>
            )}
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
            {displayedCourses.map((course) => {
              const Icon = course.icon;
              return (
                <Card
                  key={course.id}
                  id={`course-card-${course.id}`}
                  className="hover:shadow-lg"
                >
                  <CardContent className="p-6">
                    {/* Course Header */}
                    <div className="flex items-start gap-3 mb-4">
                      <div
                        className={`w-12 h-12 rounded-lg bg-gradient-to-br ${course.color} flex items-center justify-center`}
                      >
                        <Icon className="h-6 w-6 text-white" />
                      </div>
                      <div className="flex-1">
                        <h3 className="font-semibold text-sm mb-1">
                          {course.title}
                        </h3>
                        <p className="text-xs text-gray-600 mb-2">
                          {course.description}
                        </p>
                      </div>
                    </div>

                    {/* University */}
                    <div className="flex items-center gap-2 mb-3">
                      <GraduationCap className="h-4 w-4 text-blue-600" />
                      <span className="text-xs text-blue-600 font-medium">
                        {course.university}
                      </span>
                    </div>

                    {/* Course Info */}
                    <div className="flex items-center justify-between mb-4">
                      <span className="text-xs text-gray-600">
                        {course.duration}
                      </span>
                      <div className="flex items-center gap-1">
                        <Star className="h-4 w-4 fill-yellow-400 text-yellow-400" />
                        <span className="text-xs">{course.rating}</span>
                      </div>
                    </div>

                    {/* Progress (if enrolled) */}
                    {course.progress && (
                      <div className="mb-4">
                        <div className="flex justify-between text-xs mb-1">
                          <span>Progress</span>
                          <span>{course.progress}%</span>
                        </div>
                        <div className="w-full bg-gray-200 rounded-full h-2">
                          <div
                            className="bg-blue-500 h-2 rounded-full"
                            style={{ width: `${course.progress}%` }}
                          />
                        </div>
                      </div>
                    )}

                    {/* Price */}
                    <div className="text-center mb-4">
                      <div className="text-xl font-bold text-blue-600">
                        {course.price > 0 ? `$${course.price}` : "Free"}
                      </div>
                    </div>

                    {/* Action Button */}
                    <Button
                      onClick={() => {
                        if (course.locked) {
                          alert(
                            "This course is locked. Complete prerequisite courses to unlock.",
                          );
                          return;
                        }
                        // Fast immediate open for the built-in Personality Test course to improve perceived load time
                        if (
                          String(course.id) === "personality-test-course" ||
                          String(course.title).toLowerCase() ===
                            "personality test"
                        ) {
                          try {
                            milestoneDetailCache.clear();
                          } catch (e) {
                            /* ignore */
                          }
                          setSelectedCourse(course);
                          setShowPayment(true);
                        } else {
                          course.progress
                            ? navigate(
                                `/train-your-twin-app/courses/${course.id}`,
                              )
                            : handleEnrollClick(course);
                        }
                      }}
                      className={`w-full text-xs ${
                        course.locked
                          ? "bg-gray-400 hover:bg-gray-500 cursor-not-allowed"
                          : course.progress
                            ? "bg-green-600 hover:bg-green-700"
                            : "bg-blue-600 hover:bg-blue-700"
                      }`}
                      disabled={course.locked}
                    >
                      {course.locked ? (
                        <>
                          <Lock className="h-4 w-4 mr-2" />
                          Locked
                        </>
                      ) : course.progress ? (
                        <>
                          <PlayCircle className="h-4 w-4 mr-2" />
                          Continue
                        </>
                      ) : (
                        <>
                          <Plus className="h-4 w-4 mr-2" />
                          Add Skill
                        </>
                      )}
                    </Button>
                  </CardContent>
                </Card>
              );
            })}
          </div>
        )}

        {/* Empty State */}
        {!onlyShowCourseId && filteredCourses.length === 0 && (
          <div className="text-center py-12">
            <BookOpen className="h-12 w-12 text-gray-400 mx-auto mb-4" />
            <h3 className="text-base font-medium mb-2">No courses found</h3>
            <p className="text-sm text-gray-600">
              Try adjusting your search or filter
            </p>
          </div>
        )}
      </div>
    </div>
  );
};

export default TwinCourses;
