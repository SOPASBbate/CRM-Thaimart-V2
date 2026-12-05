import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  BookOpenText,
  Check,
  Copy,
  Edit3,
  Layers,
  Loader2,
  MessageSquare,
  MessageSquareText,
  Pin,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  Wand2,
  X,
  Zap,
} from 'lucide-react';
import {
  DEFAULT_FAQ_CATEGORIES,
  FAQ_TONE_OPTIONS,
  parseFaqCategoriesInput,
  parseFaqTagsInput,
  requestFaqAiAssist,
  STARTER_FAQ_SEEDS,
} from '../lib/faqService.ts';
import { buildInstantFaqAssist, type FaqAssistSource } from '../lib/instantFaq.ts';
import {
  createFaqCategoriesBatchDoc,
  createFaqDoc,
  deleteAllFaqCategoriesDoc,
  deleteFaqCategoryDoc,
  deleteFaqDoc,
  formatActionErrorMessage,
  seedSampleFaqsDoc,
  toggleFaqPinDoc,
  updateFaqDoc,
} from '../lib/firestoreService.ts';
import { copyTextToClipboard } from '../lib/clipboard.ts';
import { formatThaiDate } from '../lib/sla.ts';
import type {
  FaqAiAssistResponse,
  FaqCategoryItem,
  FaqItem,
  FaqTone,
  UserPublic,
} from '../types.ts';

interface FaqViewProps {
  currentUser: UserPublic;
  faqs: FaqItem[];
  faqCategories: FaqCategoryItem[];
  loading: boolean;
  loadingCategories: boolean;
  onNotify: (message: string, tone?: 'success' | 'info' | 'error') => void;
}

export const FaqView: React.FC<FaqViewProps> = ({
  currentUser,
  faqs,
  faqCategories,
  loading,
  loadingCategories,
  onNotify,
}) => {
  const canManageFaqs = currentUser.role === 'admin' || currentUser.role === 'tl';

  const [searchQuery, setSearchQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [showArchived, setShowArchived] = useState(false);
  const [copiedFaqId, setCopiedFaqId] = useState<string | null>(null);
  const [busyPinId, setBusyPinId] = useState<string | null>(null);
  const [seedingSamples, setSeedingSamples] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  // Hybrid Instant FAQ + AI Assistant state
  const [customerQuery, setCustomerQuery] = useState('');
  const [selectedFaqForAi, setSelectedFaqForAi] = useState<FaqItem | null>(null);
  const [tone, setTone] = useState<FaqTone>('official_chat');
  const [variationSeed, setVariationSeed] = useState(1);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [aiResult, setAiResult] = useState<FaqAiAssistResponse | null>(null);
  const [resultSource, setResultSource] = useState<FaqAssistSource | null>(null);
  const [instantConfidence, setInstantConfidence] = useState<'high' | 'partial' | 'none' | null>(null);
  const [matchedKeywords, setMatchedKeywords] = useState<string[]>([]);
  const [lastInstantContext, setLastInstantContext] = useState<{
    mode: 'search_and_answer' | 'rephrase';
    faqItem: FaqItem | null;
    querySnapshot: string;
  } | null>(null);
  const [draftReply, setDraftReply] = useState('');
  const [copiedAiReply, setCopiedAiReply] = useState(false);
  const [showSourceCompare, setShowSourceCompare] = useState(true);

  // Create / Edit Modal state
  const [modalOpen, setModalOpen] = useState(false);
  const [editingFaq, setEditingFaq] = useState<FaqItem | null>(null);
  const [formTitle, setFormTitle] = useState('');
  const [formCategory, setFormCategory] = useState<string>('');
  const [formTagsInput, setFormTagsInput] = useState('');
  const [formMasterAnswer, setFormMasterAnswer] = useState('');
  const [formKeyFacts, setFormKeyFacts] = useState('');
  const [formInternalNote, setFormInternalNote] = useState('');
  const [formPinned, setFormPinned] = useState(false);
  const [formArchived, setFormArchived] = useState(false);
  const [formBusy, setFormBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [busyDeleteId, setBusyDeleteId] = useState<string | null>(null);

  // Category Management Modal state (TL & Admin only)
  const [categoryModalOpen, setCategoryModalOpen] = useState(false);
  const [categoryInput, setCategoryInput] = useState('');
  const [categoryBusy, setCategoryBusy] = useState(false);
  const [busyDeleteCatId, setBusyDeleteCatId] = useState<string | null>(null);
  const [confirmDeleteAllCats, setConfirmDeleteAllCats] = useState(false);
  const [categoryError, setCategoryError] = useState<string | null>(null);

  const searchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const isEditable =
        target?.tagName === 'INPUT' ||
        target?.tagName === 'TEXTAREA' ||
        target?.tagName === 'SELECT' ||
        target?.isContentEditable;

      if (
        (event.key === '/' && !isEditable) ||
        ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k')
      ) {
        event.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  const activeFaqs = useMemo(() => faqs.filter((item) => !item.is_archived), [faqs]);

  const managedCategoryNames = useMemo(
    () => faqCategories.map((c) => c.name),
    [faqCategories]
  );

  const faqCountByCategory = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of faqs) {
      if (!showArchived || !canManageFaqs) {
        if (item.is_archived) continue;
      }
      const key = item.category.trim();
      if (!key) continue;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [faqs, showArchived, canManageFaqs]);

  useEffect(() => {
    if (categoryFilter === 'all') return;
    const existsInManaged = managedCategoryNames.includes(categoryFilter);
    if (!existsInManaged) {
      setCategoryFilter('all');
    }
  }, [categoryFilter, managedCategoryNames]);

  useEffect(() => {
    if (!modalOpen) return;
    if (!formCategory && managedCategoryNames.length > 0) {
      setFormCategory(managedCategoryNames[0]);
    } else if (
      !editingFaq &&
      formCategory &&
      managedCategoryNames.length > 0 &&
      !managedCategoryNames.includes(formCategory)
    ) {
      setFormCategory(managedCategoryNames[0]);
    } else if (!editingFaq && managedCategoryNames.length === 0 && formCategory) {
      setFormCategory('');
    }
  }, [modalOpen, editingFaq, formCategory, managedCategoryNames]);

  const filteredFaqs = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return faqs.filter((item) => {
      if (!canManageFaqs && item.is_archived) return false;
      if (canManageFaqs && !showArchived && item.is_archived) return false;
      if (categoryFilter !== 'all' && item.category !== categoryFilter) return false;
      if (!q) return true;
      const hay = [
        item.title,
        item.category,
        item.tags.join(' '),
        item.master_answer,
        item.key_facts,
        item.internal_note,
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [faqs, canManageFaqs, showArchived, categoryFilter, searchQuery]);

  const matchedSourceFaqs = useMemo(() => {
    if (!aiResult?.matchedFaqIds.length) return [];
    const byId = new Map(faqs.map((f) => [f.id, f]));
    return aiResult.matchedFaqIds
      .map((id) => byId.get(id))
      .filter((item): item is FaqItem => Boolean(item));
  }, [aiResult, faqs]);

  const openCreateModal = () => {
    if (!canManageFaqs) return;
    setEditingFaq(null);
    setFormTitle('');
    setFormCategory(managedCategoryNames[0] ?? '');
    setFormTagsInput('');
    setFormMasterAnswer('');
    setFormKeyFacts('');
    setFormInternalNote('');
    setFormPinned(false);
    setFormArchived(false);
    setFormError(null);
    setModalOpen(true);
  };

  const openEditModal = (item: FaqItem) => {
    if (!canManageFaqs) return;
    setEditingFaq(item);
    setFormTitle(item.title);
    setFormCategory(item.category || managedCategoryNames[0] || '');
    setFormTagsInput(item.tags.join(', '));
    setFormMasterAnswer(item.master_answer);
    setFormKeyFacts(item.key_facts);
    setFormInternalNote(item.internal_note);
    setFormPinned(item.is_pinned);
    setFormArchived(item.is_archived);
    setFormError(null);
    setModalOpen(true);
  };

  const openCategoryModal = () => {
    if (!canManageFaqs) return;
    setCategoryError(null);
    setConfirmDeleteAllCats(false);
    setCategoryModalOpen(true);
  };

  const handleSaveFaq = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canManageFaqs || formBusy) return;
    setFormError(null);
    if (!formCategory.trim()) {
      setFormError('กรุณาเพิ่มและเลือกหมวดหมู่ FAQ ก่อนบันทึก');
      return;
    }
    setFormBusy(true);
    try {
      const payload = {
        title: formTitle,
        category: formCategory,
        tags: parseFaqTagsInput(formTagsInput),
        master_answer: formMasterAnswer,
        key_facts: formKeyFacts,
        internal_note: formInternalNote,
        is_pinned: formPinned,
        is_archived: formArchived,
      };
      if (editingFaq) {
        await updateFaqDoc(currentUser, editingFaq, payload);
        onNotify('อัปเดตข้อมูล FAQ เรียบร้อยแล้ว', 'success');
      } else {
        await createFaqDoc(currentUser, payload);
        onNotify('เพิ่ม FAQ ใหม่เข้าคลังเรียบร้อยแล้ว', 'success');
      }
      setModalOpen(false);
      setEditingFaq(null);
    } catch (err) {
      setFormError(formatActionErrorMessage(err, 'ไม่สามารถบันทึกข้อมูล FAQ ได้'));
    } finally {
      setFormBusy(false);
    }
  };

  const handleTogglePin = async (item: FaqItem) => {
    if (!canManageFaqs || busyPinId) return;
    setActionError(null);
    setBusyPinId(item.id);
    try {
      await toggleFaqPinDoc(currentUser, item);
      onNotify(item.is_pinned ? 'ยกเลิกปักหมุด FAQ แล้ว' : 'ปักหมุด FAQ ไว้ด้านบนแล้ว', 'info');
    } catch (err) {
      setActionError(formatActionErrorMessage(err, 'ไม่สามารถอัปเดตสถานะปักหมุดได้'));
    } finally {
      setBusyPinId(null);
    }
  };

  const handleDeleteFaq = async (faqId: string) => {
    if (!canManageFaqs || busyDeleteId) return;
    setActionError(null);
    setBusyDeleteId(faqId);
    try {
      await deleteFaqDoc(currentUser, faqId);
      setConfirmDeleteId(null);
      if (selectedFaqForAi?.id === faqId) {
        setSelectedFaqForAi(null);
      }
      onNotify('ลบ FAQ ออกจากคลังแล้ว', 'info');
    } catch (err) {
      setActionError(formatActionErrorMessage(err, 'ไม่สามารถลบ FAQ ได้'));
    } finally {
      setBusyDeleteId(null);
    }
  };

  const handleSeedSamples = async () => {
    if (!canManageFaqs || seedingSamples) return;
    setActionError(null);
    setSeedingSamples(true);
    try {
      const created = await seedSampleFaqsDoc(currentUser, STARTER_FAQ_SEEDS, faqCategories);
      onNotify(`นำเข้าชุด FAQ ตัวอย่าง ${created} รายการเรียบร้อยแล้ว`, 'success');
    } catch (err) {
      setActionError(formatActionErrorMessage(err, 'ไม่สามารถนำเข้า FAQ ตัวอย่างได้'));
    } finally {
      setSeedingSamples(false);
    }
  };

  const handleAddCategories = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canManageFaqs || categoryBusy) return;
    setCategoryError(null);
    const names = parseFaqCategoriesInput(categoryInput);
    if (names.length === 0) {
      setCategoryError('กรุณาระบุชื่อหมวดหมู่อย่างน้อย 1 รายการ');
      return;
    }
    setCategoryBusy(true);
    try {
      const { createdCount, skippedDuplicates } = await createFaqCategoriesBatchDoc(
        currentUser,
        names,
        faqCategories
      );
      setCategoryInput('');
      setConfirmDeleteAllCats(false);
      const skipNote =
        skippedDuplicates.length > 0 ? ` (ข้ามชื่อซ้ำ ${skippedDuplicates.length} รายการ)` : '';
      onNotify(`เพิ่มหมวดหมู่ FAQ ${createdCount} รายการเรียบร้อยแล้ว${skipNote}`, 'success');
    } catch (err) {
      setCategoryError(formatActionErrorMessage(err, 'ไม่สามารถเพิ่มหมวดหมู่ FAQ ได้'));
    } finally {
      setCategoryBusy(false);
    }
  };

  const handleSeedDefaultCategories = async () => {
    if (!canManageFaqs || categoryBusy) return;
    setCategoryError(null);
    setCategoryBusy(true);
    try {
      const { createdCount } = await createFaqCategoriesBatchDoc(
        currentUser,
        [...DEFAULT_FAQ_CATEGORIES],
        faqCategories
      );
      setConfirmDeleteAllCats(false);
      onNotify(`เพิ่มหมวดหมู่เริ่มต้นทั้งหมด ${createdCount} หมวดเรียบร้อยแล้ว`, 'success');
    } catch (err) {
      setCategoryError(formatActionErrorMessage(err, 'ไม่สามารถเพิ่มหมวดหมู่เริ่มต้นได้'));
    } finally {
      setCategoryBusy(false);
    }
  };

  const handleDeleteCategory = async (cat: FaqCategoryItem) => {
    if (!canManageFaqs || categoryBusy || busyDeleteCatId) return;
    setCategoryError(null);
    setBusyDeleteCatId(cat.id);
    try {
      await deleteFaqCategoryDoc(currentUser, cat.id);
      if (categoryFilter === cat.name) {
        setCategoryFilter('all');
      }
      onNotify(`ลบหมวดหมู่ "${cat.name}" แล้ว`, 'info');
    } catch (err) {
      setCategoryError(formatActionErrorMessage(err, 'ไม่สามารถลบหมวดหมู่ FAQ ได้'));
    } finally {
      setBusyDeleteCatId(null);
    }
  };

  const handleDeleteAllCategories = async () => {
    if (!canManageFaqs || categoryBusy) return;
    setCategoryError(null);
    setCategoryBusy(true);
    try {
      const removedCount = await deleteAllFaqCategoriesDoc(currentUser, faqCategories);
      setConfirmDeleteAllCats(false);
      setCategoryFilter('all');
      onNotify(`ลบหมวดหมู่ FAQ ทั้งหมด (${removedCount} หมวด) เรียบร้อยแล้ว`, 'info');
    } catch (err) {
      setCategoryError(formatActionErrorMessage(err, 'ไม่สามารถลบหมวดหมู่ทั้งหมดได้'));
    } finally {
      setCategoryBusy(false);
    }
  };

  const handleCopyText = async (text: string, source: { faqId?: string; isAi?: boolean }) => {
    const ok = await copyTextToClipboard(text);
    if (ok) {
      if (source.faqId) {
        setCopiedFaqId(source.faqId);
        window.setTimeout(() => {
          setCopiedFaqId((prev) => (prev === source.faqId ? null : prev));
        }, 1600);
      }
      if (source.isAi) {
        setCopiedAiReply(true);
        window.setTimeout(() => setCopiedAiReply(false), 1600);
      }
      onNotify('คัดลอกคำตอบสำหรับส่งลูกค้าแล้ว', 'success');
    } else {
      onNotify('ไม่สามารถคัดลอกอัตโนมัติได้ กรุณาคัดลอกข้อความด้วยตนเอง', 'error');
    }
  };

  const runInstantAssist = (opts: {
    mode: 'search_and_answer' | 'rephrase';
    faqItem?: FaqItem | null;
    nextSeed?: number;
    nextTone?: FaqTone;
    queryOverride?: string;
  }) => {
    const targetTone = opts.nextTone ?? tone;
    const targetSeed = opts.nextSeed ?? variationSeed;
    const targetQuery = (opts.queryOverride ?? customerQuery).trim();
    const instant = buildInstantFaqAssist({
      mode: opts.mode,
      customerQuery: targetQuery,
      selectedFaq: opts.faqItem ?? null,
      tone: targetTone,
      variationSeed: targetSeed,
      faqs: activeFaqs,
    });
    setAiError(null);
    setResultSource('instant_free');
    setInstantConfidence(instant.confidence);
    setMatchedKeywords(instant.matchedTerms);
    setLastInstantContext({
      mode: opts.mode,
      faqItem: opts.faqItem ?? null,
      querySnapshot: targetQuery,
    });
    setAiResult(instant);
    setDraftReply(instant.replyText);
    setShowSourceCompare(true);
  };

  const runAiAssist = async (opts: {
    mode: 'search_and_answer' | 'rephrase';
    faqItem?: FaqItem | null;
    nextSeed?: number;
    avoidRepeating?: string;
  }) => {
    if (aiLoading) return;
    setAiError(null);
    setAiLoading(true);
    try {
      const seedToUse = opts.nextSeed ?? variationSeed;
      const result = await requestFaqAiAssist({
        mode: opts.mode,
        customerQuery: customerQuery.trim(),
        selectedFaqId: opts.faqItem?.id,
        currentDraftText: opts.avoidRepeating,
        tone,
        variationSeed: seedToUse,
        faqs: activeFaqs,
      });
      setResultSource('gemini_ai');
      setInstantConfidence(null);
      setMatchedKeywords([]);
      setLastInstantContext(null);
      setAiResult(result);
      setDraftReply(result.replyText);
      setShowSourceCompare(true);
    } catch (err) {
      setAiError(err instanceof Error ? err.message : 'ไม่สามารถเรียกผู้ช่วย AI ได้');
    } finally {
      setAiLoading(false);
    }
  };

  const handleToneSelect = (nextTone: FaqTone) => {
    setTone(nextTone);
    if (resultSource === 'instant_free' && lastInstantContext) {
      runInstantAssist({
        mode: lastInstantContext.mode,
        faqItem: lastInstantContext.faqItem,
        nextSeed: variationSeed,
        nextTone,
        queryOverride: lastInstantContext.querySnapshot,
      });
    }
  };

  const handleSearchAndAnswer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!customerQuery.trim()) return;
    setSelectedFaqForAi(null);
    const nextSeed = 1;
    setVariationSeed(nextSeed);
    if (activeFaqs.length === 0) {
      await runAiAssist({
        mode: 'search_and_answer',
        faqItem: null,
        nextSeed,
      });
      return;
    }
    runInstantAssist({
      mode: 'search_and_answer',
      faqItem: null,
      nextSeed,
    });
  };

  const handleInstantFormatSpecificFaq = (item: FaqItem) => {
    const nextSeed = selectedFaqForAi?.id === item.id ? variationSeed + 1 : 1;
    setSelectedFaqForAi(item);
    setVariationSeed(nextSeed);
    runInstantAssist({
      mode: 'rephrase',
      faqItem: item,
      nextSeed,
    });
  };

  const handleRephraseSpecificFaq = async (item: FaqItem) => {
    setSelectedFaqForAi(item);
    const nextSeed = variationSeed + 1;
    setVariationSeed(nextSeed);
    await runAiAssist({
      mode: 'rephrase',
      faqItem: item,
      nextSeed,
      avoidRepeating:
        selectedFaqForAi?.id === item.id && draftReply ? draftReply : item.master_answer,
    });
  };

  const handleShuffleInstantVariation = () => {
    if (!lastInstantContext) return;
    const nextSeed = variationSeed + 1;
    setVariationSeed(nextSeed);
    runInstantAssist({
      mode: lastInstantContext.mode,
      faqItem: lastInstantContext.faqItem,
      nextSeed,
      queryOverride: lastInstantContext.querySnapshot,
    });
  };

  const handleAskGeminiFromCurrent = async () => {
    const nextSeed = variationSeed + 1;
    setVariationSeed(nextSeed);
    await runAiAssist({
      mode: selectedFaqForAi ? 'rephrase' : 'search_and_answer',
      faqItem: selectedFaqForAi,
      nextSeed,
      avoidRepeating: draftReply || selectedFaqForAi?.master_answer || '',
    });
  };

  const parsedFormTags = useMemo(() => parseFaqTagsInput(formTagsInput), [formTagsInput]);
  const selectedToneOption = useMemo(
    () => FAQ_TONE_OPTIONS.find((opt) => opt.id === tone) ?? FAQ_TONE_OPTIONS[0],
    [tone]
  );
  const needsCarefulReview = Boolean(
    aiResult &&
      (aiResult.hasUnverifiedInfo ||
        aiResult.matchedFaqIds.length === 0 ||
        aiResult.unverifiedTopics.length > 0)
  );

  return (
    <div className="space-y-6">
      {/* Header & Top Toolbar */}
      <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">
            คลังคำตอบ FAQ &amp; ผู้ช่วยปรับสำนวน AI
          </h1>
          <p className="text-sm text-slate-500 mt-1 tabular-nums">
            ทั้งหมด {activeFaqs.length} หัวข้อพร้อมใช้งาน
            {canManageFaqs && faqs.length > activeFaqs.length
              ? ` · เก็บถาวร ${faqs.length - activeFaqs.length} หัวข้อ`
              : ''}
            <span className="hidden sm:inline"> · กด / หรือ ⌘K เพื่อค้นหาคำตอบด่วน</span>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {canManageFaqs && (
            <>
              <button
                type="button"
                onClick={openCategoryModal}
                className="crm-btn-interactive inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 px-3 py-2 text-xs font-medium text-slate-700 whitespace-nowrap shrink-0 cursor-pointer tabular-nums"
              >
                <Layers className="w-3.5 h-3.5 shrink-0 text-slate-500" />
                <span>จัดการหมวดหมู่ ({faqCategories.length})</span>
              </button>

              <button
                type="button"
                onClick={() => setShowArchived((v) => !v)}
                className={`crm-btn-interactive inline-flex items-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer ${
                  showArchived
                    ? 'border-slate-900 bg-slate-900 text-white'
                    : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                }`}
              >
                <span>{showArchived ? 'ซ่อนรายการที่เก็บถาวร' : 'ดูรายการที่เก็บถาวร'}</span>
              </button>

              <button
                type="button"
                onClick={openCreateModal}
                className="crm-btn-interactive inline-flex items-center gap-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 px-4 py-2 text-xs font-medium text-white whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5 shrink-0" />
                <span>เพิ่ม FAQ ใหม่</span>
              </button>
            </>
          )}
        </div>
      </div>

      {actionError && (
        <div
          role="alert"
          className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 flex items-center justify-between gap-3"
        >
          <span>{actionError}</span>
          <button
            type="button"
            onClick={() => setActionError(null)}
            className="text-xs font-medium underline shrink-0 cursor-pointer"
          >
            ปิด
          </button>
        </div>
      )}

      {/* Search & Category Segmented Bar */}
      <div className="crm-surface-card rounded-xl border border-slate-200 bg-white p-4 space-y-3">
        <div className="flex flex-col sm:flex-row gap-3">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              ref={searchInputRef}
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="ค้นหาคำถาม คำค้นหา หรือข้อความคำตอบ (เช่น คืนเงิน, ใบกำกับภาษี, OTP)..."
              className="w-full rounded-lg border border-slate-200 bg-slate-50 focus:bg-white pl-10 pr-9 py-2 text-sm text-slate-900 placeholder:text-slate-400"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label="ล้างคำค้นหา"
                className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>
        </div>

        <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 crm-scrollbar">
          <button
            type="button"
            onClick={() => setCategoryFilter('all')}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer tabular-nums ${
              categoryFilter === 'all'
                ? 'bg-blue-50 text-blue-800'
                : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
            }`}
          >
            ทุกหมวดหมู่ ({faqs.filter((f) => (showArchived && canManageFaqs ? true : !f.is_archived)).length})
          </button>
          {faqCategories.map((cat) => {
            const count = faqCountByCategory.get(cat.name) ?? 0;
            const active = categoryFilter === cat.name;
            return (
              <button
                key={cat.id}
                type="button"
                onClick={() => setCategoryFilter(cat.name)}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer tabular-nums ${
                  active
                    ? 'bg-blue-50 text-blue-800'
                    : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                }`}
              >
                {cat.name} ({count})
              </button>
            );
          })}
          {!loadingCategories && faqCategories.length === 0 && (
            <span className="text-xs text-slate-400 px-2 whitespace-nowrap">
              {canManageFaqs
                ? 'ยังไม่มีหมวดหมู่ (กด "จัดการหมวดหมู่" เพื่อเพิ่ม)'
                : 'ยังไม่มีหมวดหมู่ที่ตั้งไว้'}
            </span>
          )}
        </div>
      </div>

      {/* Main 2-Column Workspace */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        {/* Left Column: Structured FAQ Directory */}
        <section className="xl:col-span-7 space-y-4">
          {loading ? (
            <div className="space-y-4">
              {[1, 2, 3].map((idx) => (
                <div
                  key={idx}
                  className="rounded-xl border border-slate-200 bg-white p-5 space-y-3 animate-pulse"
                >
                  <div className="h-3.5 w-48 bg-slate-200 rounded" />
                  <div className="h-5 w-3/4 bg-slate-200 rounded" />
                  <div className="h-16 w-full bg-slate-100 rounded" />
                </div>
              ))}
            </div>
          ) : filteredFaqs.length === 0 ? (
            <div className="crm-surface-card rounded-xl border border-slate-200 bg-white p-8 text-center space-y-4">
              <div className="w-11 h-11 rounded-xl bg-slate-100 text-slate-500 flex items-center justify-center mx-auto">
                <BookOpenText className="w-5 h-5" />
              </div>
              <div className="space-y-1 max-w-md mx-auto">
                <h2 className="text-base font-semibold text-slate-900">
                  {faqs.length === 0 ? 'ยังไม่มีข้อมูล FAQ ในคลังความรู้' : 'ไม่พบ FAQ ที่ตรงกับเงื่อนไข'}
                </h2>
                <p className="text-sm text-slate-500">
                  {faqs.length === 0
                    ? canManageFaqs
                      ? 'เริ่มสร้างคลังคำตอบมาตรฐานให้ทีม CS ค้นหาและให้ AI ช่วยปรับสำนวนตอบลูกค้าได้ทันที'
                      : 'กรุณาแจ้งผู้ดูแลระบบ (Admin / TL) เพื่อเพิ่มชุดคำถาม-คำตอบมาตรฐานเข้าสู่คลัง'
                    : 'ลองเปลี่ยนคำค้นหา หรือล้างตัวกรองหมวดหมู่เพื่อดูรายการทั้งหมด'}
                </p>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-2.5 pt-1">
                {searchQuery || categoryFilter !== 'all' ? (
                  <button
                    type="button"
                    onClick={() => {
                      setSearchQuery('');
                      setCategoryFilter('all');
                    }}
                    className="crm-btn-interactive rounded-lg border border-slate-200 bg-white hover:bg-slate-50 px-4 py-2 text-xs font-medium text-slate-700 cursor-pointer"
                  >
                    ล้างตัวกรองทั้งหมด
                  </button>
                ) : null}
                {faqs.length === 0 && canManageFaqs && (
                  <>
                    <button
                      type="button"
                      onClick={handleSeedSamples}
                      disabled={seedingSamples}
                      className="crm-btn-interactive inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 px-4 py-2 text-xs font-medium text-slate-800 cursor-pointer disabled:opacity-60"
                    >
                      {seedingSamples ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Sparkles className="w-3.5 h-3.5 text-blue-700" />
                      )}
                      <span>นำเข้า FAQ ตัวอย่างเริ่มต้น (5 ข้อ)</span>
                    </button>
                    <button
                      type="button"
                      onClick={openCreateModal}
                      className="crm-btn-interactive inline-flex items-center gap-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 px-4 py-2 text-xs font-medium text-white cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>สร้าง FAQ แรก</span>
                    </button>
                  </>
                )}
              </div>
            </div>
          ) : (
            filteredFaqs.map((item) => {
              const isMatchedByAi = Boolean(aiResult?.matchedFaqIds.includes(item.id));
              const isSelectedForAi = selectedFaqForAi?.id === item.id;
              const isCopied = copiedFaqId === item.id;
              const isConfirmingDelete = confirmDeleteId === item.id;

              return (
                <article
                  key={item.id}
                  className={`crm-surface-card rounded-xl border bg-white p-5 transition-colors ${
                    isSelectedForAi || isMatchedByAi
                      ? 'border-blue-400 ring-1 ring-blue-100'
                      : 'border-slate-200'
                  } ${item.is_archived ? 'opacity-70' : ''}`}
                >
                  {/* Quiet unboxed metadata line */}
                  <div className="flex items-start justify-between gap-3">
                    <div className="text-xs text-slate-500 flex flex-wrap items-center gap-x-2 gap-y-0.5 min-w-0">
                      <span className="font-medium text-slate-700">{item.category}</span>
                      {item.is_pinned && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-medium text-blue-700">ปักหมุด</span>
                        </>
                      )}
                      {item.is_archived && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-medium text-amber-700">เก็บถาวร</span>
                        </>
                      )}
                      {isMatchedByAi && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-medium text-emerald-700">
                            {resultSource === 'instant_free' ? 'จับคู่คำตอบข้อนี้ (ฟรี)' : 'AI อ้างอิงข้อนี้'}
                          </span>
                        </>
                      )}
                      <span aria-hidden="true">·</span>
                      <span className="tabular-nums">
                        อัปเดต {formatThaiDate(item.updated_at)} โดย {item.updated_by_name}
                      </span>
                    </div>

                    {canManageFaqs && (
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => handleTogglePin(item)}
                          disabled={busyPinId === item.id}
                          title={item.is_pinned ? 'เลิกปักหมุด' : 'ปักหมุดไว้ด้านบน'}
                          aria-label={item.is_pinned ? 'เลิกปักหมุด' : 'ปักหมุด'}
                          className={`p-1.5 rounded-lg transition-colors cursor-pointer ${
                            item.is_pinned
                              ? 'text-blue-700 bg-blue-50 hover:bg-blue-100'
                              : 'text-slate-400 hover:text-slate-700 hover:bg-slate-100'
                          }`}
                        >
                          <Pin className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => openEditModal(item)}
                          title="แก้ไข FAQ"
                          aria-label="แก้ไข FAQ"
                          className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition-colors cursor-pointer"
                        >
                          <Edit3 className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setConfirmDeleteId(isConfirmingDelete ? null : item.id)
                          }
                          title="ลบ FAQ"
                          aria-label="ลบ FAQ"
                          className="p-1.5 rounded-lg text-slate-400 hover:text-red-600 hover:bg-red-50 transition-colors cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    )}
                  </div>

                  {/* Question Heading */}
                  <h2 className="text-base font-semibold text-slate-900 mt-1.5">
                    {item.title}
                  </h2>

                  {item.tags.length > 0 && (
                    <p className="text-xs text-slate-500 mt-1">
                      คำค้น: {item.tags.join(' · ')}
                    </p>
                  )}

                  {/* Inline delete confirmation */}
                  {isConfirmingDelete && (
                    <div className="mt-3 pt-3 border-t border-red-100 flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="text-red-700 font-medium">
                        ยืนยันลบหัวข้อ FAQ นี้ออกจากระบบถาวร?
                      </span>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 cursor-pointer"
                        >
                          ยกเลิก
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeleteFaq(item.id)}
                          disabled={busyDeleteId === item.id}
                          className="px-3 py-1.5 rounded-lg bg-red-600 hover:bg-red-700 text-white font-medium cursor-pointer disabled:opacity-60"
                        >
                          {busyDeleteId === item.id ? 'กำลังลบ...' : 'ยืนยันลบ'}
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Master Customer Reply */}
                  <div className="mt-4 pt-3.5 border-t border-slate-100">
                    <div className="text-xs font-semibold text-slate-500 mb-1.5">
                      คำตอบมาตรฐาน (สำหรับส่งลูกค้า)
                    </div>
                    <p className="text-sm text-slate-800 leading-relaxed whitespace-pre-wrap">
                      {item.master_answer}
                    </p>
                  </div>

                  {/* Key Facts & Internal Note (flat hairline blocks, no nested card clutter) */}
                  {item.key_facts && (
                    <div className="mt-3.5 pt-3 border-t border-slate-100">
                      <div className="text-xs font-semibold text-slate-700">
                        ข้อมูลสำคัญห้ามเพี้ยน (SLA / ตัวเลข / เงื่อนไข)
                      </div>
                      <p className="text-xs text-slate-700 mt-1 whitespace-pre-wrap leading-relaxed tabular-nums">
                        {item.key_facts}
                      </p>
                    </div>
                  )}

                  {item.internal_note && (
                    <div className="mt-3 pt-3 border-t border-slate-100 bg-amber-50/50 -mx-5 px-5 py-2.5">
                      <div className="text-xs font-semibold text-amber-900">
                        แนวทางภายในสำหรับ CS (ห้ามส่งให้ลูกค้า)
                      </div>
                      <p className="text-xs text-amber-900/90 mt-0.5 whitespace-pre-wrap leading-relaxed">
                        {item.internal_note}
                      </p>
                    </div>
                  )}

                  {/* Action Row */}
                  <div className="mt-4 pt-3.5 border-t border-slate-100 flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => handleCopyText(item.master_answer, { faqId: item.id })}
                      className="crm-btn-interactive inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 px-3.5 py-2 text-xs font-medium text-slate-800 whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      {isCopied ? (
                        <Check className="w-3.5 h-3.5 text-emerald-600" />
                      ) : (
                        <Copy className="w-3.5 h-3.5 text-slate-500" />
                      )}
                      <span>{isCopied ? 'คัดลอกแล้ว' : 'คัดลอกคำตอบหลัก'}</span>
                    </button>

                    {!item.is_archived && (
                      <>
                        <button
                          type="button"
                          onClick={() => handleInstantFormatSpecificFaq(item)}
                          className="crm-btn-interactive inline-flex items-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50 hover:bg-emerald-100 px-3.5 py-2 text-xs font-medium text-emerald-800 whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          <Zap className="w-3.5 h-3.5" />
                          <span>ปรับคำพร้อมส่ง (ฟรี)</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => handleRephraseSpecificFaq(item)}
                          disabled={aiLoading}
                          className="crm-btn-interactive inline-flex items-center gap-1.5 rounded-lg border border-blue-200 bg-blue-50 hover:bg-blue-100 px-3.5 py-2 text-xs font-medium text-blue-800 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60"
                        >
                          <Wand2 className="w-3.5 h-3.5" />
                          <span>ปรับสำนวนด้วย AI</span>
                        </button>
                      </>
                    )}
                  </div>
                </article>
              );
            })
          )}
        </section>

        {/* Right Column: Sticky Hybrid Instant FAQ + AI Out-of-FAQ Assistant */}
        <aside className="xl:col-span-5 xl:sticky xl:top-24">
          <div className="crm-surface-card rounded-xl border border-slate-200 bg-white p-5 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-slate-900 flex items-center gap-2">
                  <Zap className="w-4 h-4 text-emerald-600 shrink-0" />
                  <span>Hybrid Instant FAQ &amp; ผู้ช่วย AI</span>
                </h2>
                <p className="text-xs text-slate-500 mt-1 leading-relaxed">
                  ค้นหาและปรับคำให้คงความหมายเดิมทันทีแบบ{' '}
                  <span className="font-semibold text-emerald-700">ฟรีไม่จำกัด</span>{' '}
                  (ไม่เติมคำทักทาย/ปิดท้ายยาวเกินจำเป็น) และเก็บโควต้า AI ไว้ใช้เฉพาะคำถามนอกคลัง FAQ
                </p>
              </div>
              {(selectedFaqForAi || aiResult || customerQuery) && (
                <button
                  type="button"
                  onClick={() => {
                    setSelectedFaqForAi(null);
                    setCustomerQuery('');
                    setAiResult(null);
                    setResultSource(null);
                    setInstantConfidence(null);
                    setMatchedKeywords([]);
                    setLastInstantContext(null);
                    setDraftReply('');
                    setAiError(null);
                  }}
                  className="text-xs text-slate-500 hover:text-slate-800 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  ล้างผลลัพธ์
                </button>
              )}
            </div>

            {selectedFaqForAi && (
              <div className="pt-3 border-t border-slate-100 flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-xs text-blue-700 font-medium">
                    กำลังปรับสำนวนจาก FAQ ที่เลือก
                  </div>
                  <div className="text-xs font-semibold text-slate-900 truncate">
                    {selectedFaqForAi.title}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setSelectedFaqForAi(null)}
                  className="text-xs text-slate-500 hover:text-slate-800 shrink-0 cursor-pointer"
                >
                  เปลี่ยนเป็นค้นหาทั่วไป
                </button>
              </div>
            )}

            <form onSubmit={handleSearchAndAnswer} className="space-y-3.5">
              <div>
                <label
                  htmlFor="faq-ai-query"
                  className="block text-xs font-semibold text-slate-700 mb-1.5"
                >
                  ข้อความคำถามจากลูกค้า (รองรับหลายคำถามในข้อความเดียว)
                </label>
                <textarea
                  id="faq-ai-query"
                  rows={3}
                  value={customerQuery}
                  onChange={(e) => setCustomerQuery(e.target.value)}
                  maxLength={2000}
                  placeholder="เช่น ลูกค้าถามว่า: ยกเลิกออเดอร์แล้วได้เงินคืนกี่วัน แล้วขอใบกำกับภาษีย้อนหลังเดือนที่แล้วได้ไหมคะ?"
                  className="w-full rounded-lg border border-slate-200 bg-slate-50 focus:bg-white px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 resize-y"
                />
              </div>

              {/* Official Channel Tone Segmented Selector */}
              <div className="space-y-1.5">
                <div className="text-xs font-semibold text-slate-700">
                  ช่องทางและโทนภาษาตอบลูกค้า (ออฟฟิเชียลของบริษัท)
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 p-1 rounded-lg bg-slate-100">
                  {FAQ_TONE_OPTIONS.map((opt) => {
                    const active = tone === opt.id;
                    const Icon = opt.id === 'official_chat' ? MessageSquare : MessageSquareText;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => handleToneSelect(opt.id)}
                        title={opt.hint}
                        className={`inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-md text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                          active
                            ? 'bg-white text-slate-900 shadow-sm'
                            : 'text-slate-600 hover:text-slate-900'
                        }`}
                      >
                        <Icon className="w-3.5 h-3.5 shrink-0" />
                        <span>{opt.label}</span>
                      </button>
                    );
                  })}
                </div>
                <p className="text-[11px] text-slate-500 leading-relaxed">
                  {selectedToneOption.hint}
                </p>
              </div>

              {activeFaqs.length === 0 && (
                <div className="rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2 text-[11px] text-amber-900">
                  คลัง FAQ ยังไม่มีข้อมูล — สามารถกดให้ AI ช่วยคิดคำตอบเบื้องต้นให้ได้ โดยจะติดป้ายเตือนให้ตรวจสอบอย่างละเอียดก่อนส่งลูกค้า
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="submit"
                  disabled={aiLoading || !customerQuery.trim()}
                  className="crm-btn-interactive flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 px-4 py-2.5 text-xs font-medium text-white whitespace-nowrap cursor-pointer disabled:opacity-50"
                >
                  {aiLoading ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : activeFaqs.length > 0 ? (
                    <Zap className="w-3.5 h-3.5 text-emerald-400" />
                  ) : (
                    <Sparkles className="w-3.5 h-3.5" />
                  )}
                  <span>
                    {aiLoading
                      ? 'กำลังประมวลผลด้วย AI...'
                      : activeFaqs.length > 0
                        ? 'ค้นหาและปรับคำทันที (ฟรี)'
                        : 'ให้ AI ช่วยร่างคำตอบ'}
                  </span>
                </button>

                {resultSource === 'instant_free' && aiResult && aiResult.matchedFaqIds.length > 0 && (
                  <button
                    type="button"
                    onClick={handleShuffleInstantVariation}
                    className="crm-btn-interactive inline-flex items-center justify-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50 hover:bg-emerald-100 px-3 py-2.5 text-xs font-medium text-emerald-800 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>ปรับคำใหม่ (ฟรี)</span>
                  </button>
                )}

                {activeFaqs.length > 0 && (customerQuery.trim() || selectedFaqForAi) && (
                  <button
                    type="button"
                    onClick={handleAskGeminiFromCurrent}
                    disabled={aiLoading || (!selectedFaqForAi && !customerQuery.trim())}
                    title="เรียก Gemini AI ช่วยคิดหรือเรียบเรียงคำตอบเพิ่มเติม (ใช้โควต้า AI)"
                    className="crm-btn-interactive inline-flex items-center justify-center gap-1.5 rounded-lg border border-blue-200 bg-blue-50 hover:bg-blue-100 px-3 py-2.5 text-xs font-medium text-blue-800 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    <span>
                      {resultSource === 'gemini_ai' ? 'สุ่มสำนวน AI ใหม่' : 'ใช้ AI ช่วยคิด/เกลาเพิ่ม'}
                    </span>
                  </button>
                )}
              </div>
            </form>

            {aiError && (
              <div
                role="alert"
                className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-800 flex items-start gap-2"
              >
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{aiError}</span>
              </div>
            )}

            {/* Hybrid Instant / AI Draft Output + Fact Check */}
            {aiResult && (
              <div className="pt-4 border-t border-slate-200 space-y-3.5">
                {resultSource === 'instant_free' && aiResult.matchedFaqIds.length === 0 ? (
                  <div
                    role="status"
                    className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3.5 text-xs text-amber-950 space-y-2.5"
                  >
                    <div className="flex items-start gap-2 font-bold text-amber-900">
                      <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                      <span>ไม่พบหัวข้อที่ตรงในคลัง FAQ (ยังไม่เสียโควต้า AI)</span>
                    </div>
                    <p className="text-amber-900/90 leading-relaxed pl-6">
                      คำถามนี้อาจอยู่นอกคลังข้อมูลมาตรฐาน กดปุ่มด้านล่างเพื่อให้ Gemini AI ช่วยคิดคำตอบเบื้องต้นและติดป้ายแจ้งเตือนให้ตรวจสอบอย่างละเอียด
                    </p>
                    <div className="pl-6">
                      <button
                        type="button"
                        onClick={handleAskGeminiFromCurrent}
                        disabled={aiLoading || !customerQuery.trim()}
                        className="crm-btn-interactive inline-flex items-center gap-1.5 rounded-lg bg-blue-700 hover:bg-blue-800 px-3.5 py-2 text-xs font-medium text-white cursor-pointer disabled:opacity-50"
                      >
                        {aiLoading ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Sparkles className="w-3.5 h-3.5" />
                        )}
                        <span>ให้ AI ช่วยคิดคำตอบนอกคลัง FAQ</span>
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    {resultSource === 'instant_free' ? (
                      <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-xs text-emerald-950 space-y-1">
                        <div className="flex items-center gap-2 font-semibold text-emerald-900">
                          <Zap className="w-4 h-4 text-emerald-600 shrink-0" />
                          <span className="tabular-nums">
                            จับคู่คลัง FAQ ทันที · ฟรีไม่จำกัด ({matchedSourceFaqs.length} หัวข้อ)
                          </span>
                        </div>
                        {matchedKeywords.length > 0 && (
                          <div className="pl-6 text-[11px] text-emerald-800">
                            คำที่จับคู่ได้: {matchedKeywords.join(' · ')}
                          </div>
                        )}
                        {instantConfidence === 'partial' && aiResult.missingInfoNote && (
                          <div className="pl-6 pt-1 text-[11px] text-amber-900">
                            {aiResult.missingInfoNote}
                          </div>
                        )}
                      </div>
                    ) : needsCarefulReview ? (
                      <div
                        role="status"
                        className="rounded-lg border border-amber-300 bg-amber-50 px-3.5 py-3 text-xs text-amber-950 space-y-1.5"
                      >
                        <div className="flex items-start gap-2 font-bold text-amber-900">
                          <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                          <span>
                            ไม่มีข้อมูลใน FAQ — AI ช่วยคิดคำตอบ (กรุณาตรวจสอบอย่างละเอียด)
                          </span>
                        </div>
                        <p className="text-amber-900/90 leading-relaxed pl-6">
                          {aiResult.missingInfoNote ||
                            'คำตอบนี้มีส่วนที่ไม่มีข้อมูลในคลัง FAQ ของบริษัท กรุณาตรวจสอบนโยบาย ตัวเลข และเงื่อนไขจริงก่อนคัดลอกส่งลูกค้า'}
                        </p>
                        {aiResult.unverifiedTopics.length > 0 && (
                          <div className="pl-6 pt-0.5">
                            <div className="font-semibold text-amber-900">
                              ประเด็นที่ไม่มีใน FAQ (ต้องตรวจเพิ่ม):
                            </div>
                            <ul className="list-disc pl-4 mt-0.5 space-y-0.5 text-amber-900/95">
                              {aiResult.unverifiedTopics.map((topic, idx) => (
                                <li key={idx}>{topic}</li>
                              ))}
                            </ul>
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="rounded-lg border border-blue-200 bg-blue-50 px-3.5 py-2 text-xs text-blue-900 flex items-center gap-2 font-medium">
                        <ShieldCheck className="w-4 h-4 text-blue-600 shrink-0" />
                        <span className="tabular-nums">
                          เรียบเรียงโดย Gemini AI จากคลัง FAQ ({matchedSourceFaqs.length} หัวข้อ)
                        </span>
                      </div>
                    )}

                    <div className="flex items-center justify-between gap-2">
                      <div className="text-xs font-semibold text-slate-900">
                        ร่างคำตอบสำหรับส่งลูกค้า (ปรับแก้ก่อนคัดลอกได้)
                      </div>
                      <button
                        type="button"
                        onClick={() => handleCopyText(draftReply, { isAi: true })}
                        disabled={!draftReply.trim()}
                        className="crm-btn-interactive inline-flex items-center gap-1.5 rounded-lg bg-blue-700 hover:bg-blue-800 px-3 py-1.5 text-xs font-medium text-white whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                      >
                        {copiedAiReply ? (
                          <Check className="w-3.5 h-3.5" />
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                        <span>{copiedAiReply ? 'คัดลอกแล้ว' : 'คัดลอกคำตอบ'}</span>
                      </button>
                    </div>

                    <textarea
                      rows={6}
                      value={draftReply}
                      onChange={(e) => setDraftReply(e.target.value)}
                      className={`w-full rounded-lg border px-3.5 py-2.5 text-sm text-slate-900 leading-relaxed resize-y ${
                        resultSource === 'gemini_ai' && needsCarefulReview
                          ? 'border-amber-300 bg-amber-50/30 focus:bg-white'
                          : 'border-slate-200 bg-slate-50 focus:bg-white'
                      }`}
                    />

                    {resultSource === 'gemini_ai' && !needsCarefulReview && aiResult.missingInfoNote && (
                      <div className="rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900">
                        <span className="font-semibold">หมายเหตุสำหรับ CS: </span>
                        {aiResult.missingInfoNote}
                      </div>
                    )}

                    {aiResult.preservedFacts.length > 0 && (
                      <div className="pt-2 border-t border-slate-100">
                        <div className="text-xs font-semibold text-slate-600 mb-1">
                          เงื่อนไขและตัวเลขสำคัญที่คงไว้ครบถ้วน
                        </div>
                        <ul className="space-y-1 text-xs text-slate-700 list-disc pl-4 tabular-nums">
                          {aiResult.preservedFacts.map((fact, idx) => (
                            <li key={idx}>{fact}</li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {matchedSourceFaqs.length > 0 && (
                      <div className="pt-2 border-t border-slate-100 space-y-2">
                        <button
                          type="button"
                          onClick={() => setShowSourceCompare((v) => !v)}
                          className="w-full flex items-center justify-between text-xs font-semibold text-slate-700 hover:text-slate-900 cursor-pointer"
                        >
                          <span className="tabular-nums">
                            เทียบต้นฉบับ FAQ ที่อ้างอิง ({matchedSourceFaqs.length} ข้อ)
                          </span>
                          <span className="text-blue-700 font-medium">
                            {showSourceCompare ? 'ซ่อนต้นฉบับ' : 'ดูต้นฉบับ'}
                          </span>
                        </button>

                    {showSourceCompare && (
                      <div className="space-y-3 pt-1">
                        {matchedSourceFaqs.map((src) => (
                          <div
                            key={src.id}
                            className="pt-2.5 border-t border-slate-100 first:border-t-0 first:pt-0 text-xs space-y-1"
                          >
                            <div className="font-semibold text-slate-900">
                              {src.title} · <span className="text-slate-500 font-normal">{src.category}</span>
                            </div>
                            <p className="text-slate-600 leading-relaxed whitespace-pre-wrap">
                              {src.master_answer}
                            </p>
                            {src.key_facts && (
                              <p className="text-slate-800 font-medium tabular-nums">
                                ข้อมูลห้ามเพี้ยน: {src.key_facts}
                              </p>
                            )}
                            {src.internal_note && (
                              <p className="text-amber-800">
                                แนวทาง CS (ห้ามส่งลูกค้า): {src.internal_note}
                              </p>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
                  </>
                )}
              </div>
            )}
          </div>
        </aside>
      </div>

      {/* Create / Edit FAQ Modal (Admin & TL only) */}
      {modalOpen && canManageFaqs && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div
            className="fixed inset-0 bg-slate-900/50"
            onClick={() => {
              if (!formBusy) setModalOpen(false);
            }}
          />
          <div className="relative w-full max-w-2xl max-h-[90vh] overflow-y-auto crm-scrollbar rounded-xl border border-slate-200 bg-white shadow-xl p-6 space-y-5">
            <div className="flex items-center justify-between gap-4 border-b border-slate-100 pb-3">
              <h2 className="text-lg font-bold text-slate-900">
                {editingFaq ? 'แก้ไขข้อมูล FAQ' : 'เพิ่มข้อมูล FAQ ใหม่'}
              </h2>
              <button
                type="button"
                onClick={() => !formBusy && setModalOpen(false)}
                aria-label="ปิดหน้าต่าง"
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {formError && (
              <div
                role="alert"
                className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-800"
              >
                {formError}
              </div>
            )}

            <form onSubmit={handleSaveFaq} className="space-y-4">
              <div>
                <label
                  htmlFor="faq-form-title"
                  className="block text-xs font-semibold text-slate-700 mb-1"
                >
                  หัวข้อ / คำถามหลักที่ลูกค้าพบบ่อย <span className="text-red-600">*</span>
                </label>
                <input
                  id="faq-form-title"
                  type="text"
                  required
                  maxLength={200}
                  value={formTitle}
                  onChange={(e) => setFormTitle(e.target.value)}
                  placeholder="เช่น ขอคืนเงิน / ยกเลิกคำสั่งซื้อ ใช้เวลากี่วัน"
                  className="w-full rounded-lg border border-slate-200 px-3.5 py-2 text-sm text-slate-900"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label
                      htmlFor="faq-form-category"
                      className="block text-xs font-semibold text-slate-700"
                    >
                      หมวดหมู่ <span className="text-red-600">*</span>
                    </label>
                    <button
                      type="button"
                      onClick={openCategoryModal}
                      className="text-[11px] font-medium text-blue-700 hover:underline cursor-pointer"
                    >
                      จัดการหมวดหมู่
                    </button>
                  </div>
                  {managedCategoryNames.length === 0 && !editingFaq ? (
                    <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 flex items-center justify-between gap-2">
                      <span>ยังไม่มีหมวดหมู่ในระบบ</span>
                      <button
                        type="button"
                        onClick={openCategoryModal}
                        className="px-2.5 py-1 rounded-md bg-slate-900 text-white text-[11px] font-medium whitespace-nowrap cursor-pointer"
                      >
                        เพิ่มหมวดหมู่
                      </button>
                    </div>
                  ) : (
                    <select
                      id="faq-form-category"
                      required
                      value={formCategory}
                      onChange={(e) => setFormCategory(e.target.value)}
                      className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900"
                    >
                      {managedCategoryNames.map((cat) => (
                        <option key={cat} value={cat}>
                          {cat}
                        </option>
                      ))}
                      {editingFaq &&
                        editingFaq.category &&
                        !managedCategoryNames.includes(editingFaq.category) && (
                          <option value={editingFaq.category}>
                            {editingFaq.category} (หมวดหมู่เดิมที่ถูกลบ)
                          </option>
                        )}
                    </select>
                  )}
                </div>

                <div>
                  <label
                    htmlFor="faq-form-tags"
                    className="block text-xs font-semibold text-slate-700 mb-1 tabular-nums"
                  >
                    คำค้นหาที่ลูกค้าชอบถาม (คั่นด้วยลูกน้ำ , · {parsedFormTags.length}/12)
                  </label>
                  <input
                    id="faq-form-tags"
                    type="text"
                    value={formTagsInput}
                    onChange={(e) => setFormTagsInput(e.target.value)}
                    placeholder="เช่น คืนเงิน, refund, ยกเลิกออเดอร์"
                    className="w-full rounded-lg border border-slate-200 px-3.5 py-2 text-sm text-slate-900"
                  />
                </div>
              </div>

              <div>
                <label
                  htmlFor="faq-form-answer"
                  className="block text-xs font-semibold text-slate-700 mb-1"
                >
                  คำตอบมาตรฐาน (สำหรับส่งลูกค้าและให้ AI นำไปปรับสำนวน){' '}
                  <span className="text-red-600">*</span>
                </label>
                <textarea
                  id="faq-form-answer"
                  required
                  rows={4}
                  maxLength={4000}
                  value={formMasterAnswer}
                  onChange={(e) => setFormMasterAnswer(e.target.value)}
                  placeholder="ระบุคำตอบมาตรฐานที่ชัดเจน ถูกต้องตามนโยบายบริษัท..."
                  className="w-full rounded-lg border border-slate-200 px-3.5 py-2 text-sm text-slate-900"
                />
              </div>

              <div>
                <label
                  htmlFor="faq-form-facts"
                  className="block text-xs font-semibold text-slate-700 mb-1"
                >
                  ข้อมูลสำคัญห้ามเพี้ยน (ตัวเลข, SLA, ค่าธรรมเนียม, เงื่อนไขเฉพาะ, ลิงก์)
                </label>
                <textarea
                  id="faq-form-facts"
                  rows={2}
                  maxLength={1000}
                  value={formKeyFacts}
                  onChange={(e) => setFormKeyFacts(e.target.value)}
                  placeholder="เช่น โอนเงินคืน 3-5 วันทำการ | บัตรเครดิต 7-14 วันทำการ"
                  className="w-full rounded-lg border border-slate-200 px-3.5 py-2 text-sm text-slate-900"
                />
              </div>

              <div>
                <label
                  htmlFor="faq-form-internal"
                  className="block text-xs font-semibold text-slate-700 mb-1"
                >
                  หมายเหตุภายในสำหรับ CS (จะไม่ถูกนำไปตอบลูกค้าอัตโนมัติ)
                </label>
                <textarea
                  id="faq-form-internal"
                  rows={2}
                  maxLength={1500}
                  value={formInternalNote}
                  onChange={(e) => setFormInternalNote(e.target.value)}
                  placeholder="เช่น เช็กสถานะ Cancelled ในระบบหลังบ้านก่อนตอบลูกค้าทุกครั้ง"
                  className="w-full rounded-lg border border-slate-200 px-3.5 py-2 text-sm text-slate-900"
                />
              </div>

              <div className="flex flex-wrap items-center gap-5 pt-1">
                <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={formPinned}
                    onChange={(e) => setFormPinned(e.target.checked)}
                    className="rounded border-slate-300 text-blue-700"
                  />
                  <span>ปักหมุดไว้ด้านบนสุด</span>
                </label>

                {editingFaq && (
                  <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={formArchived}
                      onChange={(e) => setFormArchived(e.target.checked)}
                      className="rounded border-slate-300 text-amber-600"
                    />
                    <span>เก็บถาวร (ซ่อนจากพนักงานทั่วไปและ AI)</span>
                  </label>
                )}
              </div>

              <div className="flex items-center justify-end gap-2.5 pt-3 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setModalOpen(false)}
                  disabled={formBusy}
                  className="crm-btn-interactive rounded-lg border border-slate-200 bg-white hover:bg-slate-50 px-4 py-2 text-xs font-medium text-slate-700 cursor-pointer"
                >
                  ยกเลิก
                </button>
                <button
                  type="submit"
                  disabled={formBusy || !formCategory.trim()}
                  className="crm-btn-interactive inline-flex items-center gap-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 px-4 py-2 text-xs font-medium text-white cursor-pointer disabled:opacity-60"
                >
                  {formBusy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>{editingFaq ? 'บันทึกการแก้ไข' : 'บันทึก FAQ'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Manage FAQ Categories Modal (TL & Admin only) */}
      {categoryModalOpen && canManageFaqs && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center p-4">
          <div
            className="fixed inset-0 bg-slate-900/50"
            onClick={() => {
              if (!categoryBusy && !busyDeleteCatId) setCategoryModalOpen(false);
            }}
          />
          <div className="relative w-full max-w-xl max-h-[90vh] overflow-y-auto crm-scrollbar rounded-xl border border-slate-200 bg-white shadow-xl p-6 space-y-5">
            <div className="flex items-start justify-between gap-4 border-b border-slate-100 pb-3">
              <div>
                <h2 className="text-lg font-bold text-slate-900 flex items-center gap-2">
                  <Layers className="w-4 h-4 text-slate-700 shrink-0" />
                  <span>จัดการหมวดหมู่ FAQ</span>
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  สิทธิ์ระดับหัวหน้าทีม (TL) ขึ้นไปสามารถเพิ่มหรือลบหมวดหมู่ได้ตามต้องการ
                </p>
              </div>
              <button
                type="button"
                onClick={() => !categoryBusy && !busyDeleteCatId && setCategoryModalOpen(false)}
                aria-label="ปิดหน้าต่าง"
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {categoryError && (
              <div
                role="alert"
                className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-800"
              >
                {categoryError}
              </div>
            )}

            <form onSubmit={handleAddCategories} className="space-y-2.5">
              <label
                htmlFor="faq-cat-input"
                className="block text-xs font-semibold text-slate-700"
              >
                เพิ่มหมวดหมู่ใหม่ (พิมพ์ 1 ชื่อ หรือคั่นด้วย , / ขึ้นบรรทัดใหม่เพื่อเพิ่มทีละหลายหมวด)
              </label>
              <div className="flex flex-col sm:flex-row gap-2">
                <textarea
                  id="faq-cat-input"
                  rows={2}
                  value={categoryInput}
                  onChange={(e) => setCategoryInput(e.target.value)}
                  placeholder="เช่น การชำระเงิน / คืนเงิน, จัดส่ง / ติดตามพัสดุ"
                  className="flex-1 rounded-lg border border-slate-200 bg-slate-50 focus:bg-white px-3.5 py-2 text-sm text-slate-900 placeholder:text-slate-400 resize-y"
                />
                <button
                  type="submit"
                  disabled={categoryBusy || !categoryInput.trim()}
                  className="crm-btn-interactive inline-flex items-center justify-center gap-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 px-4 py-2 text-xs font-medium text-white whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                >
                  {categoryBusy ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Plus className="w-3.5 h-3.5" />
                  )}
                  <span>เพิ่มหมวดหมู่</span>
                </button>
              </div>
            </form>

            {/* Bulk Actions: Import all default categories / Delete all categories */}
            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={handleSeedDefaultCategories}
                disabled={categoryBusy}
                className="crm-btn-interactive inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 px-3 py-1.5 text-xs font-medium text-slate-800 cursor-pointer disabled:opacity-50"
              >
                <Sparkles className="w-3.5 h-3.5 text-blue-700" />
                <span>เพิ่มหมวดหมู่เริ่มต้นทั้งหมด ({DEFAULT_FAQ_CATEGORIES.length})</span>
              </button>

              {faqCategories.length > 0 && !confirmDeleteAllCats && (
                <button
                  type="button"
                  onClick={() => setConfirmDeleteAllCats(true)}
                  disabled={categoryBusy || Boolean(busyDeleteCatId)}
                  className="crm-btn-interactive inline-flex items-center gap-1.5 rounded-lg border border-red-200 bg-red-50 hover:bg-red-100 px-3 py-1.5 text-xs font-medium text-red-700 cursor-pointer disabled:opacity-50"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>ลบหมวดหมู่ทั้งหมด</span>
                </button>
              )}
            </div>

            {confirmDeleteAllCats && faqCategories.length > 0 && (
              <div className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-3 text-xs space-y-2">
                <div className="font-semibold text-red-800">
                  ยืนยันลบหมวดหมู่ทั้งหมด ({faqCategories.length} หมวด) ออกจากระบบ?
                </div>
                <p className="text-red-700/90">
                  รายการ FAQ ที่สร้างไว้เดิมจะไม่ถูกลบ แต่จะไม่แสดงหมวดหมู่ในตัวกรองจนกว่าจะเพิ่มหมวดหมู่ใหม่
                </p>
                <div className="flex items-center justify-end gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => setConfirmDeleteAllCats(false)}
                    disabled={categoryBusy}
                    className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 cursor-pointer"
                  >
                    ยกเลิก
                  </button>
                  <button
                    type="button"
                    onClick={handleDeleteAllCategories}
                    disabled={categoryBusy}
                    className="px-3 py-1.5 rounded-lg bg-red-600 hover:bg-red-700 text-white font-medium cursor-pointer disabled:opacity-60"
                  >
                    {categoryBusy ? 'กำลังลบทั้งหมด...' : 'ยืนยันลบทั้งหมด'}
                  </button>
                </div>
              </div>
            )}

            {/* Existing Categories List */}
            <div className="space-y-2">
              <div className="text-xs font-semibold text-slate-600 tabular-nums">
                หมวดหมู่ทั้งหมดในระบบ ({faqCategories.length})
              </div>
              {loadingCategories ? (
                <div className="text-xs text-slate-500 py-4 text-center">กำลังโหลดหมวดหมู่...</div>
              ) : faqCategories.length === 0 ? (
                <div className="rounded-lg border border-dashed border-slate-200 bg-slate-50 px-4 py-6 text-center text-xs text-slate-500">
                  ยังไม่มีหมวดหมู่ FAQ ในระบบ สามารถพิมพ์เพิ่มด้านบน หรือกด &quot;เพิ่มหมวดหมู่เริ่มต้นทั้งหมด&quot; ได้ทันที
                </div>
              ) : (
                <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200 bg-white">
                  {faqCategories.map((cat) => {
                    const usedCount = faqs.filter((f) => f.category === cat.name).length;
                    const isDeleting = busyDeleteCatId === cat.id;
                    return (
                      <li
                        key={cat.id}
                        className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-sm"
                      >
                        <div className="min-w-0">
                          <div className="font-medium text-slate-900 truncate">{cat.name}</div>
                          <div className="text-[11px] text-slate-500 tabular-nums">
                            ใช้งานอยู่ {usedCount} FAQ · เพิ่มโดย {cat.created_by_name}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleDeleteCategory(cat)}
                          disabled={categoryBusy || Boolean(busyDeleteCatId)}
                          title={`ลบหมวดหมู่ ${cat.name}`}
                          aria-label={`ลบหมวดหมู่ ${cat.name}`}
                          className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium text-slate-500 hover:text-red-700 hover:bg-red-50 transition-colors cursor-pointer disabled:opacity-50 shrink-0"
                        >
                          {isDeleting ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Trash2 className="w-3.5 h-3.5" />
                          )}
                          <span>ลบ</span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            <div className="flex justify-end pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setCategoryModalOpen(false)}
                disabled={categoryBusy || Boolean(busyDeleteCatId)}
                className="crm-btn-interactive rounded-lg border border-slate-200 bg-white hover:bg-slate-50 px-4 py-2 text-xs font-medium text-slate-700 cursor-pointer"
              >
                ปิดหน้าต่าง
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
