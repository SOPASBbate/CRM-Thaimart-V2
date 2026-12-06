import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
  writeBatch,
  type Unsubscribe,
  type WriteBatch,
} from 'firebase/firestore';
import { getApps, initializeApp } from 'firebase/app';
import {
  createUserWithEmailAndPassword,
  EmailAuthProvider,
  getAuth,
  inMemoryPersistence,
  reauthenticateWithCredential,
  setPersistence,
  signInWithEmailAndPassword,
  signOut,
  updatePassword,
  type User,
} from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';
import { auth, db, handleFirestoreError, OperationType } from './firebase.ts';
import {
  deleteServerAttachment,
  MAX_NOTE_ATTACHMENTS,
  summarizeAttachments,
} from './attachments.ts';
import {
  buildCaseUrlFromCaseNo,
  MAX_CASE_LINK_LENGTH,
  normalizeCaseUrl,
  resolveCaseLinkDisplay,
} from './caseLink.ts';
import {
  compareSlaDueAt,
  computeAlertStage,
  computeLiveSlaState,
  formatSlaWebhookText,
  needsUserAck,
  normalizeSlaDateTimeInput,
  toLocalDateInput,
} from './sla.ts';
import { dispatchTeamWebhook } from './webhookService.ts';
import type {
  AckHistoryEntry,
  AlertStage,
  AnnouncementSeverity,
  AssigneeStat,
  AttachmentKind,
  CaseActivityActionType,
  CaseActivityChangeItem,
  CaseActivityLog,
  CaseEscalation,
  CaseEscalationLog,
  CaseItem,
  CaseStatus,
  DashboardSummary,
  EscalationStatus,
  FaqCategoryItem,
  FaqItem,
  InternalNote,
  InternalNoteEditLog,
  NoteAttachment,
  NoteNotification,
  Position,
  RoleLevel,
  StaffEntry,
  Team,
  TeamAnnouncement,
  TeamStat,
  UserCaseAck,
  UserPublic,
} from '../types.ts';

const DEFAULT_TEAMS: { id: string; name: string; description: string }[] = [
  { id: 'line_oa', name: 'Line OA', description: 'ทีมดูแลลูกค้าและร้านค้าผ่านช่องทาง Line Official Account' },
  { id: 'call', name: 'Call', description: 'ทีมรับสายโทรศัพท์และประสานงานเร่งด่วน' },
  { id: 'email', name: 'Email', description: 'ทีมตอบรับและตรวจสอบเคสผ่านช่องทางอีเมล' },
  { id: 'social_media', name: 'Social Media', description: 'ทีมดูแลช่องทาง Facebook, Instagram, TikTok และคอมเมนต์' },
];

const DEFAULT_POSITIONS: { id: string; name: string; role_level: RoleLevel; is_system: boolean }[] = [
  { id: 'pos_admin', name: 'Admin', role_level: 'admin', is_system: true },
  { id: 'pos_tl', name: 'TL', role_level: 'tl', is_system: true },
  { id: 'pos_agent', name: 'Agent', role_level: 'agent', is_system: true },
];

function timestampToIso(value: unknown): string {
  if (value instanceof Timestamp) {
    return value.toDate().toISOString();
  }
  if (typeof value === 'string') {
    return value;
  }
  return new Date().toISOString();
}

export async function sha256Hex(input: string): Promise<string> {
  const encoded = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', encoded);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

const SYNTHETIC_EMAIL_DOMAIN = 'crmdesk.local';

let activeBootstrapPromise: Promise<void> | null = null;

export function resolveLoginIdentifier(usernameInput: string): { username: string; authEmail: string } {
  const raw = usernameInput.trim().toLowerCase();
  if (!raw) {
    throw new Error('กรุณากรอกชื่อผู้ใช้ (Username)');
  }
  if (raw.includes('@')) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw) || raw.length > 254) {
      throw new Error('รูปแบบชื่อผู้ใช้ไม่ถูกต้อง');
    }
    return { username: raw.split('@')[0].slice(0, 80), authEmail: raw };
  }
  if (!/^[a-z0-9._-]{3,32}$/.test(raw)) {
    throw new Error('Username ต้องมีความยาว 3-32 ตัวอักษร (ใช้ได้เฉพาะตัวอักษรภาษาอังกฤษ a-z, ตัวเลข 0-9, ., _, -)');
  }
  return { username: raw, authEmail: `${raw}@${SYNTHETIC_EMAIL_DOMAIN}` };
}

export function mapAuthErrorMessage(err: unknown, context: 'login' | 'create', username?: string): Error {
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.includes('auth/operation-not-allowed')) {
    return new Error(
      'auth/operation-not-allowed: ยังไม่ได้เปิดใช้งาน Email/Password ใน Firebase Console (Authentication → Sign-in method → Email/Password → เปิด Enable แล้วกด Save)'
    );
  }
  if (msg.includes('auth/email-already-in-use')) {
    return new Error(
      `ชื่อผู้ใช้ "${username ?? ''}" ถูกใช้งานแล้วในระบบ กรุณาเลือก Username อื่น หรือเข้าสู่ระบบด้วยบัญชีที่มีอยู่`
    );
  }
  if (msg.includes('auth/weak-password')) {
    return new Error('รหัสผ่านต้องมีความยาวอย่างน้อย 6 ตัวอักษร');
  }
  if (msg.includes('auth/invalid-email')) {
    return new Error('รูปแบบ Username ไม่ถูกต้อง (ใช้ได้เฉพาะ a-z, 0-9, ., _, - ความยาว 3-32 ตัวอักษร)');
  }
  if (
    msg.includes('auth/invalid-credential') ||
    msg.includes('auth/wrong-password') ||
    msg.includes('auth/user-not-found')
  ) {
    return new Error('ชื่อผู้ใช้ (Username) หรือรหัสผ่านไม่ถูกต้อง');
  }
  if (msg.includes('auth/too-many-requests')) {
    return new Error('ลองทำรายการผิดพลาดหลายครั้ง กรุณารอสักครู่แล้วลองใหม่อีกครั้ง');
  }
  if (msg.includes('auth/network-request-failed')) {
    return new Error('ไม่สามารถเชื่อมต่อเซิร์ฟเวอร์ยืนยันตัวตนได้ กรุณาตรวจสอบอินเทอร์เน็ตแล้วลองใหม่');
  }
  if (context === 'login' && err instanceof Error) {
    return err;
  }
  return err instanceof Error ? err : new Error(msg);
}

export class InternalNoteNotificationError extends Error {
  readonly noteSaved = true;

  constructor(message: string) {
    super(message);
    this.name = 'InternalNoteNotificationError';
  }
}

export function formatActionErrorMessage(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  if (!raw) return fallback;
  if (raw.startsWith('{') && raw.includes('"error"')) {
    try {
      const parsed = JSON.parse(raw) as { error?: string };
      if (parsed.error?.includes('Missing or insufficient permissions')) {
        return 'ไม่มีสิทธิ์ทำรายการนี้ หรือสถานะเคสมีการเปลี่ยนแปลงแล้ว กรุณารีเฟรชและลองใหม่อีกครั้ง';
      }
      if (parsed.error) return parsed.error;
    } catch {
      // fall through
    }
  }
  if (raw.includes('Missing or insufficient permissions')) {
    return 'ไม่มีสิทธิ์ทำรายการนี้ หรือสถานะเคสมีการเปลี่ยนแปลงแล้ว กรุณารีเฟรชและลองใหม่อีกครั้ง';
  }
  return raw;
}

export async function isBootstrapNeeded(): Promise<boolean> {
  try {
    const snap = await getDoc(doc(db, 'system_config', 'bootstrap'));
    return !snap.exists();
  } catch {
    return false;
  }
}

export async function signInWithUsernamePassword(usernameInput: string, password: string): Promise<User> {
  const { authEmail, username } = resolveLoginIdentifier(usernameInput);
  if (!password) {
    throw new Error('กรุณากรอกรหัสผ่าน');
  }
  try {
    const result = await signInWithEmailAndPassword(auth, authEmail, password);
    return result.user;
  } catch (err) {
    throw mapAuthErrorMessage(err, 'login', username);
  }
}

export async function signOutFirebase(): Promise<void> {
  await signOut(auth);
}

export async function changeOwnPassword(currentPassword: string, newPassword: string): Promise<void> {
  const user = auth.currentUser;
  if (!user || !user.email) {
    throw new Error('ไม่พบข้อมูลผู้ใช้งานที่กำลังเข้าสู่ระบบ');
  }
  if (!currentPassword) {
    throw new Error('กรุณากรอกรหัสผ่านปัจจุบัน');
  }
  if (newPassword.length < 6) {
    throw new Error('รหัสผ่านใหม่ต้องมีอย่างน้อย 6 ตัวอักษร');
  }
  if (currentPassword === newPassword) {
    throw new Error('รหัสผ่านใหม่ต้องไม่ซ้ำกับรหัสผ่านปัจจุบัน');
  }
  try {
    const credential = EmailAuthProvider.credential(user.email, currentPassword);
    await reauthenticateWithCredential(user, credential);
    await updatePassword(user, newPassword);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      msg.includes('auth/wrong-password') ||
      msg.includes('auth/invalid-credential')
    ) {
      throw new Error('รหัสผ่านปัจจุบันไม่ถูกต้อง');
    }
    if (msg.includes('auth/weak-password')) {
      throw new Error('รหัสผ่านใหม่ต้องมีอย่างน้อย 6 ตัวอักษร');
    }
    if (msg.includes('auth/too-many-requests')) {
      throw new Error('ลองทำรายการผิดพลาดหลายครั้ง กรุณารอสักครู่แล้วลองใหม่');
    }
    throw err instanceof Error ? err : new Error(msg);
  }
}

async function seedDefaultOrgMetadata(): Promise<void> {
  const teamsSnap = await getDocs(
    query(collection(db, 'teams'), where('is_archived', '==', false))
  ).catch((err) => handleFirestoreError(err, OperationType.LIST, 'teams'));

  const existingTeamIds = new Set(teamsSnap.docs.map((d) => d.id));
  const batch = writeBatch(db);
  let hasWrites = false;

  for (const t of DEFAULT_TEAMS) {
    if (!existingTeamIds.has(t.id)) {
      batch.set(doc(db, 'teams', t.id), {
        id: t.id,
        name: t.name,
        description: t.description,
        is_archived: false,
        created_at: serverTimestamp(),
        updated_at: serverTimestamp(),
      });
      hasWrites = true;
    }
  }

  const posSnap = await getDocs(
    query(collection(db, 'positions'), where('is_archived', '==', false))
  ).catch((err) => handleFirestoreError(err, OperationType.LIST, 'positions'));
  const existingPosIds = new Set(posSnap.docs.map((d) => d.id));

  for (const p of DEFAULT_POSITIONS) {
    if (!existingPosIds.has(p.id)) {
      batch.set(doc(db, 'positions', p.id), {
        id: p.id,
        name: p.name,
        role_level: p.role_level,
        is_system: p.is_system,
        is_archived: false,
        created_at: serverTimestamp(),
        updated_at: serverTimestamp(),
      });
      hasWrites = true;
    }
  }

  if (hasWrites) {
    await batch.commit().catch((err) => handleFirestoreError(err, OperationType.WRITE, 'teams/positions'));
  }
}

export async function bootstrapFirstAdmin(input: {
  username: string;
  password: string;
  display_name: string;
}): Promise<void> {
  if (input.username.includes('@')) {
    throw new Error('กรุณาระบุเฉพาะ Username (ไม่ต้องใส่ @ หรืออีเมล) เช่น admin');
  }
  const { username, authEmail } = resolveLoginIdentifier(input.username);
  const password = input.password ?? '';
  if (password.length < 6) {
    throw new Error('รหัสผ่านต้องมีอย่างน้อย 6 ตัวอักษร');
  }
  const displayName = input.display_name.trim().slice(0, 120);
  if (!displayName) {
    throw new Error('กรุณาระบุชื่อ-นามสกุลผู้ดูแลระบบ');
  }

  const bootstrapRef = doc(db, 'system_config', 'bootstrap');
  const existingBootstrap = await getDoc(bootstrapRef).catch(() => null);
  if (existingBootstrap?.exists()) {
    throw new Error('ระบบได้ตั้งค่าบัญชี Admin เริ่มต้นไปแล้ว กรุณาเข้าสู่ระบบด้วย Username และ Password');
  }

  let resolveGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    resolveGate = resolve;
  });
  activeBootstrapPromise = gate;

  let createdUser: User | null = null;
  let bootstrapLocked = false;
  try {
    try {
      const cred = await createUserWithEmailAndPassword(auth, authEmail, password);
      createdUser = cred.user;
    } catch (err) {
      throw mapAuthErrorMessage(err, 'create', username);
    }

    const uid = createdUser.uid;
    const staffId = await sha256Hex(authEmail);

    // Step 1: Atomically lock bootstrap and grant first admin role
    const lockBatch = writeBatch(db);
    lockBatch.set(bootstrapRef, {
      id: 'bootstrap',
      initialized: true,
      initialized_at: serverTimestamp(),
    });
    lockBatch.set(doc(db, 'admins', uid), {
      uid,
      granted_by: uid,
      granted_at: serverTimestamp(),
    });
    await lockBatch.commit();
    bootstrapLocked = true;

    // Step 2: Ensure default teams & positions exist
    await seedDefaultOrgMetadata();

    // Step 3: Create staff_directory & users operational profile
    const profileBatch = writeBatch(db);
    profileBatch.set(doc(db, 'staff_directory', staffId), {
      id: staffId,
      email: authEmail,
      username,
      display_name: displayName,
      position_id: 'pos_admin',
      position_name: 'Admin',
      role: 'admin',
      team_id: 'line_oa',
      team_name: 'Line OA',
      is_active: true,
      linked_uid: uid,
      created_at: serverTimestamp(),
      updated_at: serverTimestamp(),
    });
    profileBatch.set(doc(db, 'users', uid), {
      uid,
      staff_id: staffId,
      username,
      display_name: displayName,
      position_id: 'pos_admin',
      position_name: 'Admin',
      role: 'admin',
      team_id: 'line_oa',
      team_name: 'Line OA',
      is_active: true,
      created_at: serverTimestamp(),
      updated_at: serverTimestamp(),
    });
    await profileBatch.commit();
  } catch (err) {
    if (createdUser && !bootstrapLocked) {
      await createdUser.delete().catch(() => {});
      await signOut(auth).catch(() => {});
    }
    throw err;
  } finally {
    resolveGate();
    activeBootstrapPromise = null;
  }
}

function mapUserDocToPublic(uid: string, uData: Record<string, unknown>): UserPublic {
  const rawUsername = uData.username ? String(uData.username) : '';
  return {
    id: uid,
    uid,
    staff_id: String(uData.staff_id ?? ''),
    username: rawUsername || undefined,
    display_name: String(uData.display_name ?? ''),
    role: (uData.role as RoleLevel) ?? 'agent',
    position_id: String(uData.position_id ?? ''),
    position_name: String(uData.position_name ?? ''),
    team_id: String(uData.team_id ?? ''),
    team_name: String(uData.team_name ?? ''),
    is_active: Boolean(uData.is_active),
    created_at: timestampToIso(uData.created_at),
  };
}

async function fetchAuthoritativeUserProfile(
  uid: string,
  fallback?: UserPublic
): Promise<UserPublic> {
  const userRef = doc(db, 'users', uid);
  const snap = await getDocFromServer(userRef).catch(() =>
    getDoc(userRef).catch((err) => handleFirestoreError(err, OperationType.GET, `users/${uid}`))
  );

  if (!snap.exists()) {
    throw new Error('ไม่พบบัญชีผู้ใช้งานนี้ในระบบ กรุณาติดต่อ Admin');
  }

  const data = snap.data() as Record<string, unknown>;
  if (data.is_active !== true) {
    throw new Error('บัญชีนี้ถูกปิดการใช้งาน กรุณาติดต่อ Admin');
  }

  const mapped = mapUserDocToPublic(uid, data);
  return {
    ...mapped,
    username: mapped.username ?? fallback?.username,
  };
}

export function subscribeOwnUserProfile(
  uid: string,
  onUpdate: (profile: UserPublic) => void,
  onUnavailable: (reason: string) => void
): Unsubscribe {
  const userRef = doc(db, 'users', uid);
  return onSnapshot(
    userRef,
    (snapshot) => {
      if (!snapshot.exists()) {
        onUnavailable('ไม่พบบัญชีผู้ใช้งานนี้ในระบบ กรุณาติดต่อ Admin');
        return;
      }
      const data = snapshot.data() as Record<string, unknown>;
      if (data.is_active !== true) {
        onUnavailable('บัญชีนี้ถูกปิดการใช้งาน กรุณาติดต่อ Admin');
        return;
      }
      onUpdate(mapUserDocToPublic(uid, data));
    },
    () => {
      // Ignore transient listener errors; initial auth resolution handles fatal checks
    }
  );
}

export async function resolveAuthenticatedUser(firebaseUser: User): Promise<UserPublic> {
  if (activeBootstrapPromise) {
    await activeBootstrapPromise.catch(() => {});
  }

  const uid = firebaseUser.uid;
  const emailLower = (firebaseUser.email ?? '').trim().toLowerCase();

  const existingUserRef = doc(db, 'users', uid);
  const existingUserSnap = await getDocFromServer(existingUserRef)
    .catch(() => getDoc(existingUserRef))
    .catch((err) => handleFirestoreError(err, OperationType.GET, `users/${uid}`));

  if (existingUserSnap.exists()) {
    const uData = existingUserSnap.data() as Record<string, unknown>;
    if (uData.is_active !== true) {
      throw new Error('บัญชีนี้ถูกปิดการใช้งาน กรุณาติดต่อ Admin');
    }
    const mapped = mapUserDocToPublic(uid, uData);
    const fallbackUsername = emailLower ? emailLower.split('@')[0] : '';
    return {
      ...mapped,
      username: mapped.username ?? (fallbackUsername || undefined),
    };
  }

  // Self-heal if admin grant exists (e.g., interrupted bootstrap)
  const adminSnap = await getDoc(doc(db, 'admins', uid)).catch(() => null);
  if (adminSnap?.exists() && emailLower) {
    await seedDefaultOrgMetadata();
    const staffId = await sha256Hex(emailLower);
    const username = emailLower.split('@')[0].slice(0, 80);
    const displayName = (firebaseUser.displayName ?? username).trim().slice(0, 120) || 'Admin';

    const repairBatch = writeBatch(db);
    repairBatch.set(doc(db, 'staff_directory', staffId), {
      id: staffId,
      email: emailLower,
      username,
      display_name: displayName,
      position_id: 'pos_admin',
      position_name: 'Admin',
      role: 'admin',
      team_id: 'line_oa',
      team_name: 'Line OA',
      is_active: true,
      linked_uid: uid,
      created_at: serverTimestamp(),
      updated_at: serverTimestamp(),
    });
    repairBatch.set(existingUserRef, {
      uid,
      staff_id: staffId,
      username,
      display_name: displayName,
      position_id: 'pos_admin',
      position_name: 'Admin',
      role: 'admin',
      team_id: 'line_oa',
      team_name: 'Line OA',
      is_active: true,
      created_at: serverTimestamp(),
      updated_at: serverTimestamp(),
    });
    await repairBatch.commit().catch((err) =>
      handleFirestoreError(err, OperationType.CREATE, `users/${uid}`)
    );

    return {
      id: uid,
      uid,
      staff_id: staffId,
      username,
      display_name: displayName,
      role: 'admin',
      position_id: 'pos_admin',
      position_name: 'Admin',
      team_id: 'line_oa',
      team_name: 'Line OA',
      is_active: true,
      created_at: new Date().toISOString(),
    };
  }

  throw new Error('ไม่พบบัญชีผู้ใช้งานนี้ในระบบ กรุณาติดต่อ Admin เพื่อสร้างบัญชีและรหัสผ่านให้คุณ');
}

// ==================== REAL-TIME LISTENERS ====================

export function subscribeTeams(
  onData: (teams: Team[]) => void,
  onError: (err: Error) => void
): Unsubscribe {
  const path = 'teams';
  const q = query(collection(db, path), where('is_archived', '==', false));
  return onSnapshot(
    q,
    (snapshot) => {
      const list: Team[] = snapshot.docs.map((d) => {
        const data = d.data();
        return {
          id: d.id,
          name: String(data.name ?? ''),
          description: String(data.description ?? ''),
          is_archived: Boolean(data.is_archived),
          created_at: timestampToIso(data.created_at),
          updated_at: timestampToIso(data.updated_at),
        };
      });
      list.sort((a, b) => a.name.localeCompare(b.name, 'th'));
      onData(list);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch (wrapped) {
        onError(wrapped as Error);
      }
    }
  );
}

export function subscribePositions(
  onData: (positions: Position[]) => void,
  onError: (err: Error) => void
): Unsubscribe {
  const path = 'positions';
  const q = query(collection(db, path), where('is_archived', '==', false));
  return onSnapshot(
    q,
    (snapshot) => {
      const rank: Record<RoleLevel, number> = { admin: 1, tl: 2, agent: 3 };
      const list: Position[] = snapshot.docs.map((d) => {
        const data = d.data();
        return {
          id: d.id,
          name: String(data.name ?? ''),
          role_level: (data.role_level as RoleLevel) ?? 'agent',
          is_system: Boolean(data.is_system),
          is_archived: Boolean(data.is_archived),
          created_at: timestampToIso(data.created_at),
          updated_at: timestampToIso(data.updated_at),
        };
      });
      list.sort((a, b) => rank[a.role_level] - rank[b.role_level] || a.name.localeCompare(b.name, 'th'));
      onData(list);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch (wrapped) {
        onError(wrapped as Error);
      }
    }
  );
}

export function subscribeActiveUsers(
  onData: (users: UserPublic[]) => void,
  onError: (err: Error) => void
): Unsubscribe {
  const path = 'users';
  const q = query(collection(db, path), where('is_active', '==', true));
  return onSnapshot(
    q,
    (snapshot) => {
      const list: UserPublic[] = snapshot.docs.map((d) => {
        const data = d.data();
        return {
          id: d.id,
          uid: d.id,
          staff_id: String(data.staff_id ?? ''),
          username: data.username ? String(data.username) : undefined,
          display_name: String(data.display_name ?? ''),
          role: (data.role as RoleLevel) ?? 'agent',
          position_id: String(data.position_id ?? ''),
          position_name: String(data.position_name ?? ''),
          team_id: String(data.team_id ?? ''),
          team_name: String(data.team_name ?? ''),
          is_active: Boolean(data.is_active),
          created_at: timestampToIso(data.created_at),
        };
      });
      list.sort((a, b) => a.display_name.localeCompare(b.display_name, 'th'));
      onData(list);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch (wrapped) {
        onError(wrapped as Error);
      }
    }
  );
}

export function subscribeStaffDirectory(
  onData: (staff: StaffEntry[]) => void,
  onError: (err: Error) => void
): Unsubscribe {
  const path = 'staff_directory';
  return onSnapshot(
    collection(db, path),
    (snapshot) => {
      const rank: Record<RoleLevel, number> = { admin: 1, tl: 2, agent: 3 };
      const list: StaffEntry[] = snapshot.docs.map((d) => {
        const data = d.data();
        return {
          id: d.id,
          email: String(data.email ?? ''),
          username: data.username ? String(data.username) : undefined,
          display_name: String(data.display_name ?? ''),
          position_id: String(data.position_id ?? ''),
          position_name: String(data.position_name ?? ''),
          role: (data.role as RoleLevel) ?? 'agent',
          team_id: String(data.team_id ?? ''),
          team_name: String(data.team_name ?? ''),
          is_active: Boolean(data.is_active),
          linked_uid: String(data.linked_uid ?? ''),
          created_at: timestampToIso(data.created_at),
          updated_at: timestampToIso(data.updated_at),
        };
      });
      list.sort((a, b) => rank[a.role] - rank[b.role] || a.display_name.localeCompare(b.display_name, 'th'));
      onData(list);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch (wrapped) {
        onError(wrapped as Error);
      }
    }
  );
}

export function subscribeMyCaseAcks(
  uid: string,
  onData: (acks: UserCaseAck[]) => void,
  onError: (err: Error) => void
): Unsubscribe {
  const path = `users/${uid}/case_acks`;
  const q = query(collection(db, 'users', uid, 'case_acks'), where('user_id', '==', uid));
  return onSnapshot(
    q,
    (snapshot) => {
      const list: UserCaseAck[] = snapshot.docs.map((d) => {
        const data = d.data();
        return {
          id: d.id,
          case_id: String(data.case_id ?? ''),
          user_id: String(data.user_id ?? uid),
          ack_stage: (data.ack_stage as AlertStage) ?? 'due_today',
          sla_due_at: String(data.sla_due_at ?? ''),
          ack_at: timestampToIso(data.ack_at),
        };
      });
      onData(list);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch (wrapped) {
        onError(wrapped as Error);
      }
    }
  );
}

export interface RawCaseDoc {
  id: string;
  case_no: string;
  case_url?: string;
  shop_id: string;
  issue_summary: string;
  details: string;
  attachments?: NoteAttachment[];
  status: CaseStatus;
  team_id: string;
  team_name: string;
  assignee_id: string;
  assignee_name: string;
  created_by: string;
  sla_due_at: string;
  last_ack_at: string | null;
  last_ack_by_name: string | null;
  last_ack_level: string | null;
  resolved_at: string | null;
  pending_escalation_id?: string;
  mentioned_user_ids?: string[];
  mentioned_team_ids?: string[];
  activity_logs_initialized?: boolean;
  created_at: string;
  updated_at: string;
}

const VALID_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

function sanitizeIdArray(raw: unknown, maxLen = Number.MAX_SAFE_INTEGER): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || !VALID_ID_RE.test(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= maxLen) break;
  }
  return out;
}

export function mergeCaseMentionIds(
  freshRaw: unknown,
  fallbackArr: string[] | undefined,
  additions: string[]
): { merged: string[]; added: boolean } {
  const existingRaw = Array.isArray(freshRaw)
    ? freshRaw.filter((item): item is string => typeof item === 'string')
    : sanitizeIdArray(fallbackArr);
  const existingSet = new Set(existingRaw);
  const merged = Array.from(new Set([...additions, ...existingRaw]));
  const added = merged.some((id) => !existingSet.has(id));
  return { merged, added };
}

function sanitizeAttachments(raw: unknown): NoteAttachment[] {
  if (!Array.isArray(raw)) return [];
  const out: NoteAttachment[] = [];
  for (const item of raw.slice(0, MAX_NOTE_ATTACHMENTS)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const id = String(obj.id ?? '').trim();
    const name = String(obj.name ?? '').trim().slice(0, 255);
    const mimeType =
      String(obj.mime_type ?? '').trim().slice(0, 128) || 'application/octet-stream';
    const rawSize = Number(obj.size_bytes ?? 0);
    const sizeBytes = Number.isFinite(rawSize)
      ? Math.min(52_428_800, Math.max(0, Math.round(rawSize)))
      : 0;
    const rawKind = String(obj.kind ?? 'file');
    const kind: AttachmentKind =
      rawKind === 'image' || rawKind === 'video' || rawKind === 'file' ? rawKind : 'file';
    const url = String(obj.url ?? '').trim().slice(0, 1024);
    if (!id || !VALID_ID_RE.test(id) || !name || !url) continue;
    out.push({ id, name, mime_type: mimeType, size_bytes: sizeBytes, kind, url });
  }
  return out;
}

function mapRawCaseSnapshotDoc(id: string, data: Record<string, unknown>): RawCaseDoc {
  return {
    id,
    case_no: String(data.case_no ?? ''),
    case_url: data.case_url ? String(data.case_url) : undefined,
    shop_id: String(data.shop_id ?? ''),
    issue_summary: String(data.issue_summary ?? ''),
    details: String(data.details ?? ''),
    attachments: sanitizeAttachments(data.attachments),
    status: (data.status as CaseStatus) ?? 'todo',
    team_id: String(data.team_id ?? ''),
    team_name: String(data.team_name ?? ''),
    assignee_id: String(data.assignee_id ?? ''),
    assignee_name: String(data.assignee_name ?? ''),
    created_by: String(data.created_by ?? ''),
    sla_due_at: String(data.sla_due_at ?? ''),
    last_ack_at: data.last_ack_at ? String(data.last_ack_at) : null,
    last_ack_by_name: data.last_ack_by_name ? String(data.last_ack_by_name) : null,
    last_ack_level: data.last_ack_level ? String(data.last_ack_level) : null,
    resolved_at: data.resolved_at ? String(data.resolved_at) : null,
    pending_escalation_id: data.pending_escalation_id ? String(data.pending_escalation_id) : '',
    mentioned_user_ids: sanitizeIdArray(data.mentioned_user_ids),
    mentioned_team_ids: sanitizeIdArray(data.mentioned_team_ids),
    activity_logs_initialized: data.activity_logs_initialized === true,
    created_at: timestampToIso(data.created_at),
    updated_at: timestampToIso(data.updated_at),
  };
}

export function subscribeRawCases(
  currentUser: UserPublic,
  onData: (cases: RawCaseDoc[]) => void,
  onError: (err: Error) => void
): Unsubscribe {
  const path = 'cases';
  if (currentUser.role !== 'agent') {
    return onSnapshot(
      collection(db, path),
      (snapshot) => {
        const list = snapshot.docs.map((d) => mapRawCaseSnapshotDoc(d.id, d.data()));
        onData(list);
      },
      (error) => {
        try {
          handleFirestoreError(error, OperationType.LIST, path);
        } catch (wrapped) {
          onError(wrapped as Error);
        }
      }
    );
  }

  // Agents see their team's cases, cases they created/own, plus any cross-team cases where they or their team were @Mentioned
  const teamMap = new Map<string, RawCaseDoc>();
  const assigneeMap = new Map<string, RawCaseDoc>();
  const creatorMap = new Map<string, RawCaseDoc>();
  const mentionedUserMap = new Map<string, RawCaseDoc>();
  const mentionedTeamMap = new Map<string, RawCaseDoc>();
  let teamLoaded = false;

  const emitMerged = () => {
    if (!teamLoaded) return;
    const merged = new Map<string, RawCaseDoc>();
    teamMap.forEach((docItem, key) => merged.set(key, docItem));
    assigneeMap.forEach((docItem, key) => merged.set(key, docItem));
    creatorMap.forEach((docItem, key) => merged.set(key, docItem));
    mentionedUserMap.forEach((docItem, key) => merged.set(key, docItem));
    mentionedTeamMap.forEach((docItem, key) => merged.set(key, docItem));
    onData(Array.from(merged.values()));
  };

  const unsubTeam = onSnapshot(
    query(collection(db, path), where('team_id', '==', currentUser.team_id)),
    (snapshot) => {
      teamMap.clear();
      for (const d of snapshot.docs) {
        teamMap.set(d.id, mapRawCaseSnapshotDoc(d.id, d.data()));
      }
      teamLoaded = true;
      emitMerged();
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch (wrapped) {
        onError(wrapped as Error);
      }
    }
  );

  const unsubAssignee = onSnapshot(
    query(collection(db, path), where('assignee_id', '==', currentUser.uid)),
    (snapshot) => {
      assigneeMap.clear();
      for (const d of snapshot.docs) {
        assigneeMap.set(d.id, mapRawCaseSnapshotDoc(d.id, d.data()));
      }
      emitMerged();
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch (wrapped) {
        onError(wrapped as Error);
      }
    }
  );

  const unsubCreator = onSnapshot(
    query(collection(db, path), where('created_by', '==', currentUser.uid)),
    (snapshot) => {
      creatorMap.clear();
      for (const d of snapshot.docs) {
        creatorMap.set(d.id, mapRawCaseSnapshotDoc(d.id, d.data()));
      }
      emitMerged();
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch (wrapped) {
        onError(wrapped as Error);
      }
    }
  );

  const unsubMentionedUser = onSnapshot(
    query(collection(db, path), where('mentioned_user_ids', 'array-contains', currentUser.uid)),
    (snapshot) => {
      mentionedUserMap.clear();
      for (const d of snapshot.docs) {
        mentionedUserMap.set(d.id, mapRawCaseSnapshotDoc(d.id, d.data()));
      }
      emitMerged();
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch (wrapped) {
        onError(wrapped as Error);
      }
    }
  );

  const unsubMentionedTeam = onSnapshot(
    query(collection(db, path), where('mentioned_team_ids', 'array-contains', currentUser.team_id)),
    (snapshot) => {
      mentionedTeamMap.clear();
      for (const d of snapshot.docs) {
        mentionedTeamMap.set(d.id, mapRawCaseSnapshotDoc(d.id, d.data()));
      }
      emitMerged();
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch (wrapped) {
        onError(wrapped as Error);
      }
    }
  );

  return () => {
    unsubTeam();
    unsubAssignee();
    unsubCreator();
    unsubMentionedUser();
    unsubMentionedTeam();
  };
}

// ==================== COMPUTED ENRICHMENT & SUMMARY ====================

export function enrichCasesForUser(
  rawCases: RawCaseDoc[],
  myAcks: UserCaseAck[],
  nowMs: number
): CaseItem[] {
  const todayStr = toLocalDateInput(nowMs);
  const ackStagesMap = new Map<string, AlertStage[]>();
  const ackDatesByCaseAndSla = new Map<string, Set<string>>();

  for (const ack of myAcks) {
    const ackSlaNorm = normalizeSlaDateTimeInput(ack.sla_due_at) || ack.sla_due_at.trim();
    const stageKey = `${ack.case_id}:${ackSlaNorm}`;
    const list = ackStagesMap.get(stageKey) ?? [];
    list.push(ack.ack_stage);
    ackStagesMap.set(stageKey, list);

    const ackDate = toLocalDateInput(ack.ack_at);
    if (ackDate) {
      let dateSet = ackDatesByCaseAndSla.get(stageKey);
      if (!dateSet) {
        dateSet = new Set<string>();
        ackDatesByCaseAndSla.set(stageKey, dateSet);
      }
      dateSet.add(ackDate);
    }
  }

  const enriched = rawCases.map((row): CaseItem => {
    const slaState = computeLiveSlaState(row.sla_due_at, row.status, nowMs);
    const alertStage = computeAlertStage(row.sla_due_at, row.status, nowMs);
    const rowSlaNorm = normalizeSlaDateTimeInput(row.sla_due_at) || row.sla_due_at.trim();
    const rowKey = `${row.id}:${rowSlaNorm}`;
    const myAckStages = ackStagesMap.get(rowKey) ?? [];
    const myAckDates = Array.from(ackDatesByCaseAndSla.get(rowKey) ?? []);
    const needsAck = Boolean(alertStage && todayStr && !myAckDates.includes(todayStr));

    return {
      ...row,
      sla_state: slaState,
      alert_stage_required: alertStage,
      my_ack_stages: myAckStages,
      my_ack_dates: myAckDates,
      needs_ack: needsAck,
      ack_level_required: alertStage,
    };
  });

  enriched.sort((a, b) => {
    if (a.status === 'done' && b.status !== 'done') return 1;
    if (a.status !== 'done' && b.status === 'done') return -1;
    return compareSlaDueAt(a.sla_due_at, b.sla_due_at);
  });

  return enriched;
}

export function buildDashboardSummary(
  currentUser: UserPublic,
  cases: CaseItem[],
  teams: Team[],
  nowMs: number
): DashboardSummary {
  const isAgent = currentUser.role === 'agent';
  const teamMap = new Map<string, TeamStat>();
  const scopedTeams = isAgent ? teams.filter((t) => t.id === currentUser.team_id) : teams;

  for (const t of scopedTeams) {
    teamMap.set(t.id, {
      team_id: t.id,
      team_name: t.name,
      total_open: 0,
      todo_count: 0,
      in_progress_count: 0,
      due_today_count: 0,
      overdue_count: 0,
      done_count: 0,
    });
  }

  const assigneeMap = new Map<string, AssigneeStat>();
  let openCases = 0;
  let todoCases = 0;
  let inProgressCases = 0;
  let dueTodayCases = 0;
  let overdueCases = 0;
  let doneCases = 0;
  let unacknowledgedAlerts = 0;

  for (const c of cases) {
    const ts = teamMap.get(c.team_id);
    if (!assigneeMap.has(c.assignee_id)) {
      assigneeMap.set(c.assignee_id, {
        user_id: c.assignee_id,
        display_name: c.assignee_name,
        team_name: c.team_name,
        total_open: 0,
        due_today_count: 0,
        overdue_count: 0,
        done_count: 0,
      });
    }
    const asg = assigneeMap.get(c.assignee_id)!;

    if (c.status === 'done') {
      doneCases++;
      if (ts) ts.done_count++;
      asg.done_count++;
    } else {
      openCases++;
      if (ts) ts.total_open++;
      asg.total_open++;
      if (c.status === 'todo') {
        todoCases++;
        if (ts) ts.todo_count++;
      } else {
        inProgressCases++;
        if (ts) ts.in_progress_count++;
      }

      const liveSla = computeLiveSlaState(c.sla_due_at, c.status, nowMs);
      if (liveSla === 'due_today') {
        dueTodayCases++;
        if (ts) ts.due_today_count++;
        asg.due_today_count++;
      } else if (liveSla === 'overdue') {
        overdueCases++;
        if (ts) ts.overdue_count++;
        asg.overdue_count++;
      }
      if (needsUserAck(c, nowMs)) {
        unacknowledgedAlerts++;
      }
    }
  }

  return {
    scope: isAgent ? 'team' : 'global',
    scope_team_name: isAgent ? currentUser.team_name : null,
    totals: {
      open_cases: openCases,
      todo_cases: todoCases,
      in_progress_cases: inProgressCases,
      due_today_cases: dueTodayCases,
      overdue_cases: overdueCases,
      done_cases: doneCases,
      unacknowledged_alerts: unacknowledgedAlerts,
    },
    team_stats: Array.from(teamMap.values()),
    assignee_stats: Array.from(assigneeMap.values()).sort((a, b) => b.total_open - a.total_open),
    server_time: new Date(nowMs).toISOString(),
  };
}

// ==================== CASE MUTATIONS & AUDIT LOGS ====================

export function formatCaseStatusThai(status: CaseStatus | string): string {
  switch (status) {
    case 'todo':
      return 'รอดำเนินการ';
    case 'in_progress':
      return 'กำลังดำเนินการ';
    case 'done':
      return 'ปิดเคสแล้ว';
    default:
      return String(status || '');
  }
}

function formatAckLevelThai(level: string): string {
  switch (level) {
    case 'overdue':
      return 'เกินวันครบกำหนด SLA';
    case 'due_today':
      return 'ถึงวันครบกำหนด SLA';
    case 'due_reached':
      return 'ถึง/เกินกำหนด SLA';
    case 'pre_30m':
      return 'ก่อนครบกำหนด SLA 30 นาที';
    default:
      return level || 'แจ้งเตือน SLA';
  }
}

function formatActorDisplayName(user: UserPublic): string {
  return (
    user.display_name.trim().slice(0, 120) ||
    user.username?.trim().slice(0, 120) ||
    'ผู้ใช้งาน'
  );
}

function sanitizeActivityChanges(changes: CaseActivityChangeItem[]): CaseActivityChangeItem[] {
  return changes.slice(0, 8).map((c) => ({
    field: c.field.trim().slice(0, 64) || 'field',
    label: c.label.trim().slice(0, 80) || 'ข้อมูล',
    old_value: String(c.old_value ?? '').slice(0, 4000),
    new_value: String(c.new_value ?? '').slice(0, 4000),
  }));
}

function queueCaseActivityLog(
  batch: WriteBatch,
  caseId: string,
  params: {
    actionType: CaseActivityActionType;
    actor: UserPublic;
    title: string;
    summary?: string;
    changes?: CaseActivityChangeItem[];
    sourceRefId?: string;
  }
): string {
  const logRef = doc(collection(db, 'cases', caseId, 'activity_logs'));
  const sourceRefId = (params.sourceRefId ?? '').trim().slice(0, 128);
  batch.set(logRef, {
    id: logRef.id,
    case_id: caseId,
    action_type: params.actionType,
    actor_id: params.actor.uid,
    actor_name: formatActorDisplayName(params.actor),
    actor_role: params.actor.role,
    title: params.title.trim().slice(0, 200) || 'อัปเดตข้อมูลเคส',
    summary: (params.summary ?? '').trim().slice(0, 4000),
    changes: sanitizeActivityChanges(params.changes ?? []),
    ...(sourceRefId ? { source_ref_id: sourceRefId } : {}),
    created_at: serverTimestamp(),
  });
  return logRef.id;
}

export function subscribeCaseActivityLogs(
  caseId: string,
  onData: (logs: CaseActivityLog[]) => void,
  onError: (err: Error) => void
): Unsubscribe {
  const path = `cases/${caseId}/activity_logs`;
  const q = query(collection(db, 'cases', caseId, 'activity_logs'), where('case_id', '==', caseId));
  return onSnapshot(
    q,
    (snapshot) => {
      const logs: CaseActivityLog[] = snapshot.docs.map((d) => {
        const data = d.data();
        const rawChanges = Array.isArray(data.changes) ? data.changes : [];
        const changes: CaseActivityChangeItem[] = rawChanges
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
          .slice(0, 8)
          .map((item) => ({
            field: String(item.field ?? ''),
            label: String(item.label ?? ''),
            old_value: String(item.old_value ?? ''),
            new_value: String(item.new_value ?? ''),
          }));
        return {
          id: d.id,
          case_id: String(data.case_id ?? caseId),
          action_type: (data.action_type as CaseActivityActionType) ?? 'case_edited',
          actor_id: String(data.actor_id ?? ''),
          actor_name: String(data.actor_name ?? ''),
          actor_role: (data.actor_role as RoleLevel) ?? 'agent',
          title: String(data.title ?? ''),
          summary: String(data.summary ?? ''),
          changes,
          source_ref_id: data.source_ref_id ? String(data.source_ref_id) : undefined,
          created_at: timestampToIso(data.created_at),
        };
      });
      logs.sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
      onData(logs);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch (wrapped) {
        onError(wrapped as Error);
      }
    }
  );
}

export async function deleteCaseHistoryEntryDoc(
  currentUser: UserPublic,
  caseId: string,
  target: {
    activityLogId?: string;
    legacyAckId?: string;
    legacyEditLogRef?: { noteId: string; logId: string };
    legacyEscalationLogId?: string;
  }
): Promise<void> {
  const activeUid = auth.currentUser?.uid;
  if (!activeUid) {
    throw new Error('สิทธิ์เข้าสู่ระบบหมดอายุ กรุณาเข้าสู่ระบบใหม่อีกครั้ง');
  }
  const authUser = await fetchAuthoritativeUserProfile(activeUid, currentUser);
  if (authUser.role !== 'admin') {
    throw new Error('อนุญาตเฉพาะผู้ดูแลระบบ (Admin) เท่านั้นที่สามารถลบ Log ใน History ได้');
  }

  const batch = writeBatch(db);
  let hasDeletes = false;

  if (target.activityLogId) {
    batch.delete(doc(db, 'cases', caseId, 'activity_logs', target.activityLogId));
    hasDeletes = true;
  }
  if (target.legacyAckId) {
    batch.delete(doc(db, 'cases', caseId, 'acknowledgments', target.legacyAckId));
    hasDeletes = true;
  }
  if (target.legacyEditLogRef) {
    batch.delete(
      doc(
        db,
        'cases',
        caseId,
        'internal_notes',
        target.legacyEditLogRef.noteId,
        'edit_logs',
        target.legacyEditLogRef.logId
      )
    );
    hasDeletes = true;
  }
  if (target.legacyEscalationLogId) {
    batch.delete(doc(db, 'cases', caseId, 'escalation_logs', target.legacyEscalationLogId));
    hasDeletes = true;
  }

  if (!hasDeletes) return;

  await batch
    .commit()
    .catch((err) =>
      handleFirestoreError(err, OperationType.DELETE, `cases/${caseId}/activity_logs`)
    );
}

export function generateCaseId(): string {
  return doc(collection(db, 'cases')).id;
}

export async function createCaseDoc(
  currentUser: UserPublic,
  input: {
    id?: string;
    case_no: string;
    case_url?: string;
    shop_id?: string;
    issue_summary: string;
    details: string;
    attachments?: NoteAttachment[];
    status: CaseStatus;
    sla_due_at: string;
  },
  existingCases: CaseItem[]
): Promise<void> {
  const caseNo = input.case_no.trim().slice(0, MAX_CASE_LINK_LENGTH);
  const rawCaseUrl = (input.case_url ?? '').trim().slice(0, MAX_CASE_LINK_LENGTH);
  const shopId = (input.shop_id ?? '').trim().slice(0, 64);
  const issueSummary = input.issue_summary.trim().slice(0, 300);
  const details = input.details.trim().slice(0, 4000);
  const attachments = sanitizeAttachments(input.attachments);

  if (!caseNo || !issueSummary || !input.sla_due_at) {
    throw new Error('กรุณากรอกเลขเคส, รายละเอียดปัญหา และวันครบกำหนด SLA ให้ครบถ้วน');
  }

  const effectiveRawUrl = rawCaseUrl || buildCaseUrlFromCaseNo(caseNo);
  let caseUrl = '';
  if (effectiveRawUrl) {
    const normalizedUrl = normalizeCaseUrl(effectiveRawUrl);
    if (!normalizedUrl) {
      throw new Error('กรุณาระบุลิงก์เคส (URL) ที่ถูกต้อง โดยขึ้นต้นด้วย https:// หรือ http:// (ไม่เกิน 1,000 ตัวอักษร)');
    }
    caseUrl = normalizedUrl;
  }

  if (existingCases.some((c) => c.case_no.toLowerCase() === caseNo.toLowerCase())) {
    throw new Error(`เลขเคส "${caseNo}" มีอยู่ในระบบแล้ว`);
  }

  const activeUid = auth.currentUser?.uid;
  if (!activeUid) {
    throw new Error('สิทธิ์เข้าสู่ระบบหมดอายุ กรุณาเข้าสู่ระบบใหม่อีกครั้ง');
  }

  const authUser = await fetchAuthoritativeUserProfile(activeUid, currentUser);
  const effectiveTeamId = authUser.team_id;
  if (!effectiveTeamId || !VALID_ID_RE.test(effectiveTeamId)) {
    throw new Error('บัญชีของคุณยังไม่ได้ผูกกับทีมในระบบ กรุณาติดต่อ Admin');
  }

  const teamRef = doc(db, 'teams', effectiveTeamId);
  const teamSnap = await getDocFromServer(teamRef).catch(() => getDoc(teamRef).catch(() => null));
  if (!teamSnap?.exists()) {
    throw new Error(
      `ไม่พบข้อมูลทีม "${authUser.team_name || effectiveTeamId}" ในระบบ กรุณาติดต่อ Admin เพื่อตรวจสอบทีมที่สังกัด`
    );
  }
  const serverTeamName = String(teamSnap.data()?.name ?? authUser.team_name ?? '').trim();
  const safeTeamName = (serverTeamName || authUser.team_name.trim() || effectiveTeamId).slice(0, 80);
  const safeAssigneeName =
    authUser.display_name.trim().slice(0, 120) ||
    authUser.username?.trim().slice(0, 120) ||
    'ผู้ใช้งาน';

  const safeSlaDueAt = (normalizeSlaDateTimeInput(input.sla_due_at) || input.sla_due_at.trim()).slice(0, 64);
  if (safeSlaDueAt.length < 10) {
    throw new Error('รูปแบบวันและเวลาครบกำหนด SLA ไม่ถูกต้อง');
  }

  const requestedId = typeof input.id === 'string' ? input.id.trim() : '';
  const newRef =
    requestedId && VALID_ID_RE.test(requestedId)
      ? doc(db, 'cases', requestedId)
      : doc(collection(db, 'cases'));
  const resolvedAt = input.status === 'done' ? new Date().toISOString() : '';

  const payload = {
    id: newRef.id,
    case_no: caseNo,
    case_url: caseUrl,
    shop_id: shopId,
    issue_summary: issueSummary,
    details,
    ...(attachments.length > 0 ? { attachments } : {}),
    status: input.status,
    team_id: effectiveTeamId,
    team_name: safeTeamName,
    assignee_id: authUser.uid,
    assignee_name: safeAssigneeName,
    created_by: authUser.uid,
    sla_due_at: safeSlaDueAt,
    last_ack_at: '',
    last_ack_by: '',
    last_ack_by_name: '',
    last_ack_level: '',
    resolved_at: resolvedAt,
    pending_escalation_id: '',
    mentioned_user_ids: [] as string[],
    mentioned_team_ids: [] as string[],
    activity_logs_initialized: true,
    created_at: serverTimestamp(),
    updated_at: serverTimestamp(),
  };

  if (payload.created_by !== activeUid || payload.assignee_id !== activeUid) {
    throw new Error('ข้อมูลผู้ใช้งานไม่ตรงกับสิทธิ์การเข้าสู่ระบบปัจจุบัน กรุณารีเฟรชหน้าเว็บ');
  }

  const batch = writeBatch(db);
  batch.set(newRef, payload);
  const createChanges: CaseActivityChangeItem[] = [
    {
      field: 'status',
      label: 'สถานะเริ่มต้น',
      old_value: '',
      new_value: formatCaseStatusThai(input.status),
    },
    {
      field: 'sla_due_at',
      label: 'กำหนด SLA',
      old_value: '',
      new_value: safeSlaDueAt,
    },
  ];
  if (attachments.length > 0) {
    createChanges.push({
      field: 'attachments',
      label: 'ไฟล์แนบเริ่มต้น',
      old_value: '',
      new_value: summarizeAttachments(attachments),
    });
  }

  queueCaseActivityLog(batch, newRef.id, {
    actionType: 'case_created',
    actor: { ...authUser, team_name: safeTeamName, display_name: safeAssigneeName },
    title: 'เปิดเคสใหม่ในระบบ',
    summary: `หัวข้อปัญหา: ${issueSummary} · ทีม ${safeTeamName}`,
    changes: createChanges,
  });

  await batch
    .commit()
    .catch((err) => handleFirestoreError(err, OperationType.CREATE, `cases/${newRef.id}`));

  const resolvedCaseUrl = resolveCaseLinkDisplay(caseNo, caseUrl).url ?? '';
  void dispatchTeamWebhook({
    eventType: 'case_created',
    teamIds: [effectiveTeamId],
    caseId: newRef.id,
    caseNo: caseNo.slice(0, 200),
    caseUrl: resolvedCaseUrl,
    issueSummary,
    slaDueAt: formatSlaWebhookText(safeSlaDueAt).slice(0, 64),
    actorName: safeAssigneeName,
    notePreview: details.slice(0, 400),
    extraInfo: `${safeAssigneeName} เปิดเคสใหม่ ${caseNo} (${formatCaseStatusThai(input.status)})`,
    dedupKey: `case_created:${newRef.id}`,
  });
}

export async function updateCaseDoc(
  currentUser: UserPublic,
  editingCase: CaseItem,
  input: {
    case_no?: string;
    case_url?: string;
    shop_id?: string;
    issue_summary?: string;
    details?: string;
    attachments?: NoteAttachment[];
    status?: CaseStatus;
    sla_due_at?: string;
    team_id?: string;
    team_name?: string;
    assignee_id?: string;
    assignee_name?: string;
  },
  existingCases: CaseItem[]
): Promise<void> {
  const activeUid = auth.currentUser?.uid;
  if (!activeUid) {
    throw new Error('สิทธิ์เข้าสู่ระบบหมดอายุ กรุณาเข้าสู่ระบบใหม่อีกครั้ง');
  }
  const authUser = await fetchAuthoritativeUserProfile(activeUid, currentUser);
  const isAdmin = authUser.role === 'admin';
  const nextStatus = input.status ?? editingCase.status;
  // When transitioning into 'done' (or reopening & closing again), restart the 15-day retention timer.
  const resolvedAt =
    nextStatus === 'done'
      ? editingCase.status !== 'done' || !editingCase.resolved_at
        ? new Date().toISOString()
        : editingCase.resolved_at
      : '';

  const rawNextSla = (input.sla_due_at ?? editingCase.sla_due_at).trim();
  const safeSlaDueAt = (normalizeSlaDateTimeInput(rawNextSla) || rawNextSla).slice(0, 64);
  if (safeSlaDueAt.length < 10) {
    throw new Error('รูปแบบวันและเวลาครบกำหนด SLA ไม่ถูกต้อง');
  }

  const payload: Record<string, unknown> = {
    status: nextStatus,
    sla_due_at: safeSlaDueAt,
    resolved_at: resolvedAt,
    updated_at: serverTimestamp(),
  };

  const adminDetailChanges: CaseActivityChangeItem[] = [];
  if (isAdmin) {
    const caseNo = (input.case_no ?? editingCase.case_no).trim().slice(0, MAX_CASE_LINK_LENGTH);
    if (!caseNo) {
      throw new Error('กรุณาระบุเลขเคส');
    }
    if (
      caseNo.toLowerCase() !== editingCase.case_no.toLowerCase() &&
      existingCases.some((c) => c.id !== editingCase.id && c.case_no.toLowerCase() === caseNo.toLowerCase())
    ) {
      throw new Error(`เลขเคส "${caseNo}" มีอยู่ในระบบแล้ว`);
    }
    payload.case_no = caseNo;
    if (caseNo !== editingCase.case_no.trim()) {
      adminDetailChanges.push({
        field: 'case_no',
        label: 'เลขเคส',
        old_value: editingCase.case_no,
        new_value: caseNo,
      });
    }

    const rawCaseUrl = (
      (input.case_url !== undefined ? input.case_url.trim() : (editingCase.case_url ?? '').trim()) ||
      buildCaseUrlFromCaseNo(caseNo)
    ).slice(0, MAX_CASE_LINK_LENGTH);
    const prevCaseUrl = (editingCase.case_url ?? '').trim();
    if (rawCaseUrl) {
      const normalizedUrl = normalizeCaseUrl(rawCaseUrl);
      if (!normalizedUrl) {
        throw new Error('กรุณาระบุลิงก์เคส (URL) ที่ถูกต้อง โดยขึ้นต้นด้วย https:// หรือ http:// (ไม่เกิน 1,000 ตัวอักษร)');
      }
      payload.case_url = normalizedUrl;
      if (normalizedUrl !== prevCaseUrl) {
        adminDetailChanges.push({
          field: 'case_url',
          label: 'ลิงก์เคส (URL)',
          old_value: prevCaseUrl || '(ไม่มี)',
          new_value: normalizedUrl,
        });
      }
    } else {
      if (editingCase.case_url !== undefined) {
        payload.case_url = '';
      }
      if (prevCaseUrl) {
        adminDetailChanges.push({
          field: 'case_url',
          label: 'ลิงก์เคส (URL)',
          old_value: prevCaseUrl,
          new_value: '(นำออก)',
        });
      }
    }

    const issueSummary = (input.issue_summary ?? editingCase.issue_summary).trim().slice(0, 300);
    if (!issueSummary) {
      throw new Error('กรุณาระบุรายละเอียดปัญหา (หัวข้อเคส)');
    }
    const nextShopId = (input.shop_id ?? editingCase.shop_id).trim().slice(0, 64);
    const nextDetails = (input.details ?? editingCase.details).trim().slice(0, 4000);
    payload.shop_id = nextShopId;
    payload.issue_summary = issueSummary;
    payload.details = nextDetails;

    if (nextShopId !== editingCase.shop_id.trim()) {
      adminDetailChanges.push({
        field: 'shop_id',
        label: 'รหัสร้านค้า',
        old_value: editingCase.shop_id || '(ไม่มี)',
        new_value: nextShopId || '(ไม่มี)',
      });
    }
    if (issueSummary !== editingCase.issue_summary.trim()) {
      adminDetailChanges.push({
        field: 'issue_summary',
        label: 'หัวข้อปัญหา',
        old_value: editingCase.issue_summary,
        new_value: issueSummary,
      });
    }
    if (nextDetails !== editingCase.details.trim()) {
      adminDetailChanges.push({
        field: 'details',
        label: 'รายละเอียดเพิ่มเติม',
        old_value: editingCase.details || '(ไม่มีรายละเอียด)',
        new_value: nextDetails || '(ไม่มีรายละเอียด)',
      });
    }

    if (input.attachments !== undefined) {
      const nextAtts = sanitizeAttachments(input.attachments);
      const prevAtts = sanitizeAttachments(editingCase.attachments ?? []);
      payload.attachments = nextAtts;
      const prevSig = prevAtts.map((a) => a.id).join(',');
      const nextSig = nextAtts.map((a) => a.id).join(',');
      if (prevSig !== nextSig) {
        adminDetailChanges.push({
          field: 'attachments',
          label: 'ไฟล์แนบเคส',
          old_value: summarizeAttachments(prevAtts),
          new_value: summarizeAttachments(nextAtts),
        });
      }
    }
  }

  const reassignmentChanges: CaseActivityChangeItem[] = [];
  if (isAdmin || authUser.role === 'tl') {
    if (input.team_id && input.team_name) {
      const nextTeamName = input.team_name.slice(0, 80);
      payload.team_id = input.team_id;
      payload.team_name = nextTeamName;
      if (input.team_id !== editingCase.team_id) {
        reassignmentChanges.push({
          field: 'team_name',
          label: 'ทีมผู้รับผิดชอบ',
          old_value: editingCase.team_name,
          new_value: nextTeamName,
        });
      }
    }
    if (input.assignee_id && input.assignee_name) {
      const nextAssigneeName = input.assignee_name.slice(0, 120);
      payload.assignee_id = input.assignee_id;
      payload.assignee_name = nextAssigneeName;
      if (input.assignee_id !== editingCase.assignee_id) {
        reassignmentChanges.push({
          field: 'assignee_name',
          label: 'ผู้รับเรื่อง',
          old_value: editingCase.assignee_name,
          new_value: nextAssigneeName,
        });
      }
    }
  }

  const statusChanged = editingCase.status !== nextStatus;
  const prevSlaNorm = normalizeSlaDateTimeInput(editingCase.sla_due_at) || editingCase.sla_due_at.trim();
  const nextSlaNorm = normalizeSlaDateTimeInput(safeSlaDueAt) || safeSlaDueAt;
  const slaChanged = prevSlaNorm !== nextSlaNorm;

  const batch = writeBatch(db);
  batch.update(doc(db, 'cases', editingCase.id), payload);

  if (statusChanged) {
    const oldStatusLabel = formatCaseStatusThai(editingCase.status);
    const newStatusLabel = formatCaseStatusThai(nextStatus);
    queueCaseActivityLog(batch, editingCase.id, {
      actionType: 'status_changed',
      actor: authUser,
      title:
        nextStatus === 'done'
          ? 'ปิดเคสสำเร็จแล้ว'
          : editingCase.status === 'done'
            ? 'เปิดเคสกลับมาดำเนินการ'
            : 'ปรับสถานะเคส',
      summary:
        nextStatus === 'done'
          ? `เปลี่ยนสถานะจาก "${oldStatusLabel}" เป็น "${newStatusLabel}" (เริ่มนับเวลาเก็บข้อมูล 15 วัน)`
          : `เปลี่ยนสถานะจาก "${oldStatusLabel}" เป็น "${newStatusLabel}"`,
      changes: [
        {
          field: 'status',
          label: 'สถานะเคส',
          old_value: oldStatusLabel,
          new_value: newStatusLabel,
        },
      ],
    });
  }

  if (slaChanged) {
    queueCaseActivityLog(batch, editingCase.id, {
      actionType: 'sla_changed',
      actor: authUser,
      title: 'ปรับวันและเวลาครบกำหนด SLA',
      summary: `เปลี่ยนวันและเวลาครบกำหนด SLA โดยตรงจากหน้าแก้ไขเคส`,
      changes: [
        {
          field: 'sla_due_at',
          label: 'วันและเวลาครบกำหนด SLA',
          old_value: prevSlaNorm,
          new_value: nextSlaNorm,
        },
      ],
    });
  }

  if (reassignmentChanges.length > 0) {
    const teamMoved = reassignmentChanges.some((c) => c.field === 'team_name');
    queueCaseActivityLog(batch, editingCase.id, {
      actionType: 'assignee_changed',
      actor: authUser,
      title: teamMoved ? 'โอนย้ายทีม / เปลี่ยนผู้รับเรื่อง' : 'เปลี่ยนผู้รับผิดชอบเคส',
      summary: reassignmentChanges.map((c) => `${c.label}: ${c.old_value} → ${c.new_value}`).join(' · '),
      changes: reassignmentChanges,
    });
  }

  if (adminDetailChanges.length > 0) {
    queueCaseActivityLog(batch, editingCase.id, {
      actionType: 'case_edited',
      actor: authUser,
      title: 'แก้ไขข้อมูลเคส',
      summary: `แก้ไข ${adminDetailChanges.map((c) => c.label).join(', ')}`,
      changes: adminDetailChanges,
    });
  }

  await batch
    .commit()
    .catch((err) => handleFirestoreError(err, OperationType.UPDATE, `cases/${editingCase.id}`));

  if (statusChanged) {
    const targetTeamId = (input.team_id || editingCase.team_id || '').trim();
    const resolvedCaseNo = ((payload.case_no as string | undefined) ?? editingCase.case_no)
      .trim()
      .slice(0, 200);
    const resolvedCaseUrl =
      resolveCaseLinkDisplay(
        resolvedCaseNo,
        (payload.case_url as string | undefined) ?? editingCase.case_url
      ).url ?? '';
    const resolvedSummary = ((payload.issue_summary as string | undefined) ?? editingCase.issue_summary)
      .trim()
      .slice(0, 300);
    const oldStatusLabel = formatCaseStatusThai(editingCase.status);
    const newStatusLabel = formatCaseStatusThai(nextStatus);
    const actorDisplay = authUser.display_name.trim().slice(0, 120) || 'ผู้ใช้งาน';

    if (targetTeamId && VALID_ID_RE.test(targetTeamId)) {
      void dispatchTeamWebhook({
        eventType: 'case_status_changed',
        teamIds: [targetTeamId],
        caseId: editingCase.id,
        caseNo: resolvedCaseNo || editingCase.id,
        caseUrl: resolvedCaseUrl,
        issueSummary: resolvedSummary,
        slaDueAt: formatSlaWebhookText(nextSlaNorm).slice(0, 64),
        actorName: actorDisplay,
        extraInfo: `${actorDisplay} เปลี่ยนสถานะเคส ${resolvedCaseNo} จาก "${oldStatusLabel}" เป็น "${newStatusLabel}"`,
        dedupKey: `status:${editingCase.id}:${nextStatus}:${Date.now()}`,
      });
    }
  }
}

export async function deleteCaseDoc(caseId: string): Promise<void> {
  const caseSnap = await getDoc(doc(db, 'cases', caseId)).catch(() => null);
  const notesSnap = await getDocs(
    query(collection(db, 'cases', caseId, 'internal_notes'), where('case_id', '==', caseId))
  ).catch((err) => handleFirestoreError(err, OperationType.LIST, `cases/${caseId}/internal_notes`));

  const refsToDelete = [doc(db, 'cases', caseId)];
  const attachmentIdsToDelete: string[] = [];

  if (caseSnap?.exists()) {
    const caseData = caseSnap.data() as Record<string, unknown>;
    if (Array.isArray(caseData.attachments)) {
      for (const att of caseData.attachments) {
        if (att && typeof att === 'object' && typeof (att as { id?: unknown }).id === 'string') {
          attachmentIdsToDelete.push((att as { id: string }).id);
        }
      }
    }
  }

  for (const noteDoc of notesSnap.docs) {
    const noteData = noteDoc.data() as Record<string, unknown>;
    if (Array.isArray(noteData.attachments)) {
      for (const att of noteData.attachments) {
        if (att && typeof att === 'object' && typeof (att as { id?: unknown }).id === 'string') {
          attachmentIdsToDelete.push((att as { id: string }).id);
        }
      }
    }
    const logsSnap = await getDocs(
      query(
        collection(db, 'cases', caseId, 'internal_notes', noteDoc.id, 'edit_logs'),
        where('case_id', '==', caseId),
        where('note_id', '==', noteDoc.id)
      )
    ).catch((err) =>
      handleFirestoreError(err, OperationType.LIST, `cases/${caseId}/internal_notes/${noteDoc.id}/edit_logs`)
    );
    for (const logDoc of logsSnap.docs) {
      refsToDelete.push(logDoc.ref);
    }
    refsToDelete.push(noteDoc.ref);
  }

  const activityLogsSnap = await getDocs(
    query(collection(db, 'cases', caseId, 'activity_logs'), where('case_id', '==', caseId))
  ).catch((err) => handleFirestoreError(err, OperationType.LIST, `cases/${caseId}/activity_logs`));
  for (const actDoc of activityLogsSnap.docs) {
    refsToDelete.push(actDoc.ref);
  }

  const acksSnap = await getDocs(
    query(collection(db, 'cases', caseId, 'acknowledgments'), where('case_id', '==', caseId))
  ).catch((err) => handleFirestoreError(err, OperationType.LIST, `cases/${caseId}/acknowledgments`));
  for (const ackDoc of acksSnap.docs) {
    refsToDelete.push(ackDoc.ref);
  }

  const escLogsSnap = await getDocs(
    query(collection(db, 'cases', caseId, 'escalation_logs'), where('case_id', '==', caseId))
  ).catch((err) => handleFirestoreError(err, OperationType.LIST, `cases/${caseId}/escalation_logs`));
  for (const logDoc of escLogsSnap.docs) {
    refsToDelete.push(logDoc.ref);
  }

  const escSnap = await getDocs(
    query(collection(db, 'case_escalations'), where('case_id', '==', caseId))
  ).catch((err) => handleFirestoreError(err, OperationType.LIST, 'case_escalations'));
  for (const escDoc of escSnap.docs) {
    refsToDelete.push(escDoc.ref);
  }

  for (let i = 0; i < refsToDelete.length; i += 400) {
    const batch = writeBatch(db);
    for (const ref of refsToDelete.slice(i, i + 400)) {
      batch.delete(ref);
    }
    await batch
      .commit()
      .catch((err) => handleFirestoreError(err, OperationType.DELETE, `cases/${caseId}`));
  }

  if (attachmentIdsToDelete.length > 0) {
    await Promise.all(
      attachmentIdsToDelete.map((attId) => deleteServerAttachment(caseId, attId))
    );
  }
}

export async function acknowledgeCaseForUser(
  caseItem: CaseItem,
  currentUser: UserPublic,
  note: string,
  nowMs: number
): Promise<void> {
  const ackStage = computeAlertStage(caseItem.sla_due_at, caseItem.status, nowMs);
  if (!ackStage) return;

  const activeUid = auth.currentUser?.uid;
  if (!activeUid) {
    throw new Error('สิทธิ์เข้าสู่ระบบหมดอายุ กรุณาเข้าสู่ระบบใหม่อีกครั้ง');
  }
  const authUser = await fetchAuthoritativeUserProfile(activeUid, currentUser);

  const ackDate = toLocalDateInput(nowMs) || toLocalDateInput(Date.now()) || 'ack';
  const ackKey = `${caseItem.id}_${ackDate}`;
  const ackHistoryRef = doc(collection(db, 'cases', caseItem.id, 'acknowledgments'));
  const ackAtIso = new Date(nowMs).toISOString();
  const safeUserName =
    authUser.display_name.trim().slice(0, 120) ||
    authUser.username?.trim().slice(0, 120) ||
    'ผู้ใช้งาน';
  const safeSlaDueAt =
    (normalizeSlaDateTimeInput(caseItem.sla_due_at) || caseItem.sla_due_at).slice(0, 64) || ackDate;

  const batch = writeBatch(db);
  batch.set(doc(db, 'users', authUser.uid, 'case_acks', ackKey), {
    id: ackKey,
    case_id: caseItem.id,
    user_id: authUser.uid,
    ack_stage: ackStage,
    sla_due_at: safeSlaDueAt,
    ack_at: serverTimestamp(),
  });

  batch.set(ackHistoryRef, {
    id: ackHistoryRef.id,
    case_id: caseItem.id,
    user_id: authUser.uid,
    user_name: safeUserName,
    ack_level: ackStage,
    note: note.trim().slice(0, 500),
    ack_at: serverTimestamp(),
  });

  batch.update(doc(db, 'cases', caseItem.id), {
    last_ack_at: ackAtIso,
    last_ack_by: authUser.uid,
    last_ack_by_name: safeUserName,
    last_ack_level: ackStage,
    updated_at: serverTimestamp(),
  });

  const ackChanges: CaseActivityChangeItem[] = [
    {
      field: 'ack_stage',
      label: 'ระดับการแจ้งเตือน',
      old_value: '',
      new_value: formatAckLevelThai(ackStage),
    },
    {
      field: 'sla_due_at',
      label: 'SLA ที่รับทราบ',
      old_value: '',
      new_value: safeSlaDueAt,
    },
  ];
  queueCaseActivityLog(batch, caseItem.id, {
    actionType: 'sla_acknowledged',
    actor: authUser,
    title: `รับทราบแจ้งเตือน SLA (${formatAckLevelThai(ackStage)})`,
    summary: note.trim() ? `หมายเหตุ: ${note.trim().slice(0, 500)}` : '',
    changes: ackChanges,
    sourceRefId: ackHistoryRef.id,
  });

  await batch
    .commit()
    .catch((err) => handleFirestoreError(err, OperationType.WRITE, `cases/${caseItem.id}/acknowledge`));
}

export async function acknowledgeCasesBulkForUser(
  targets: CaseItem[],
  currentUser: UserPublic,
  nowMs: number
): Promise<void> {
  const actionable = targets.filter((c) => needsUserAck(c, nowMs));
  if (actionable.length === 0) return;

  const activeUid = auth.currentUser?.uid;
  if (!activeUid) {
    throw new Error('สิทธิ์เข้าสู่ระบบหมดอายุ กรุณาเข้าสู่ระบบใหม่อีกครั้ง');
  }
  const authUser = await fetchAuthoritativeUserProfile(activeUid, currentUser);

  const ackDate = toLocalDateInput(nowMs) || toLocalDateInput(Date.now()) || 'ack';
  const ackAtIso = new Date(nowMs).toISOString();
  const safeUserName =
    authUser.display_name.trim().slice(0, 120) ||
    authUser.username?.trim().slice(0, 120) ||
    'ผู้ใช้งาน';

  // Chunk into batches of 4 cases (<= 16 writes, <= 6 unique rule doc reads) to stay safely under Firestore's 20-read batch limit
  for (let i = 0; i < actionable.length; i += 4) {
    const chunk = actionable.slice(i, i + 4);
    const batch = writeBatch(db);
    let hasWrites = false;

    for (const item of chunk) {
      const ackStage = computeAlertStage(item.sla_due_at, item.status, nowMs);
      if (!ackStage) continue;

      const ackKey = `${item.id}_${ackDate}`;
      const ackHistoryRef = doc(collection(db, 'cases', item.id, 'acknowledgments'));
      const safeSlaDueAt =
        (normalizeSlaDateTimeInput(item.sla_due_at) || item.sla_due_at).slice(0, 64) || ackDate;

      batch.set(doc(db, 'users', authUser.uid, 'case_acks', ackKey), {
        id: ackKey,
        case_id: item.id,
        user_id: authUser.uid,
        ack_stage: ackStage,
        sla_due_at: safeSlaDueAt,
        ack_at: serverTimestamp(),
      });

      batch.set(ackHistoryRef, {
        id: ackHistoryRef.id,
        case_id: item.id,
        user_id: authUser.uid,
        user_name: safeUserName,
        ack_level: ackStage,
        note: '',
        ack_at: serverTimestamp(),
      });

      batch.update(doc(db, 'cases', item.id), {
        last_ack_at: ackAtIso,
        last_ack_by: authUser.uid,
        last_ack_by_name: safeUserName,
        last_ack_level: ackStage,
        updated_at: serverTimestamp(),
      });

      queueCaseActivityLog(batch, item.id, {
        actionType: 'sla_acknowledged',
        actor: authUser,
        title: `รับทราบแจ้งเตือน SLA (${formatAckLevelThai(ackStage)})`,
        summary: 'รับทราบแจ้งเตือนแบบหลายเคสพร้อมกัน',
        changes: [
          {
            field: 'ack_stage',
            label: 'ระดับการแจ้งเตือน',
            old_value: '',
            new_value: formatAckLevelThai(ackStage),
          },
          {
            field: 'sla_due_at',
            label: 'SLA ที่รับทราบ',
            old_value: '',
            new_value: safeSlaDueAt,
          },
        ],
        sourceRefId: ackHistoryRef.id,
      });

      hasWrites = true;
    }

    if (hasWrites) {
      await batch
        .commit()
        .catch((err) => handleFirestoreError(err, OperationType.WRITE, 'cases/acknowledge-bulk'));
    }
  }
}

export async function fetchCaseAckHistory(caseId: string): Promise<AckHistoryEntry[]> {
  const path = `cases/${caseId}/acknowledgments`;
  const q = query(collection(db, 'cases', caseId, 'acknowledgments'), where('case_id', '==', caseId));
  const snap = await getDocs(q).catch((err) => handleFirestoreError(err, OperationType.LIST, path));
  const entries: AckHistoryEntry[] = snap.docs.map((d) => {
    const data = d.data();
    return {
      id: d.id,
      case_id: String(data.case_id ?? caseId),
      user_id: String(data.user_id ?? ''),
      user_name: String(data.user_name ?? ''),
      ack_level: String(data.ack_level ?? ''),
      note: String(data.note ?? ''),
      ack_at: timestampToIso(data.ack_at),
    };
  });
  entries.sort((a, b) => new Date(b.ack_at).getTime() - new Date(a.ack_at).getTime());
  return entries;
}

export function subscribeCaseAckHistory(
  caseId: string,
  onData: (entries: AckHistoryEntry[]) => void,
  onError: (err: Error) => void
): Unsubscribe {
  const path = `cases/${caseId}/acknowledgments`;
  const q = query(collection(db, 'cases', caseId, 'acknowledgments'), where('case_id', '==', caseId));
  return onSnapshot(
    q,
    (snapshot) => {
      const entries: AckHistoryEntry[] = snapshot.docs.map((d) => {
        const data = d.data();
        return {
          id: d.id,
          case_id: String(data.case_id ?? caseId),
          user_id: String(data.user_id ?? ''),
          user_name: String(data.user_name ?? ''),
          ack_level: String(data.ack_level ?? ''),
          note: String(data.note ?? ''),
          ack_at: timestampToIso(data.ack_at),
        };
      });
      entries.sort((a, b) => new Date(b.ack_at).getTime() - new Date(a.ack_at).getTime());
      onData(entries);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch (wrapped) {
        onError(wrapped as Error);
      }
    }
  );
}

// ==================== INTERNAL NOTES & EDIT LOGS ====================

export function subscribeCaseInternalNotes(
  caseId: string,
  onData: (notes: InternalNote[]) => void,
  onError: (err: Error) => void
): Unsubscribe {
  const path = `cases/${caseId}/internal_notes`;
  const q = query(collection(db, 'cases', caseId, 'internal_notes'), where('case_id', '==', caseId));
  return onSnapshot(
    q,
    (snapshot) => {
      const list: InternalNote[] = snapshot.docs.map((d) => {
        const data = d.data();
        return {
          id: d.id,
          case_id: String(data.case_id ?? caseId),
          author_id: String(data.author_id ?? ''),
          author_name: String(data.author_name ?? ''),
          author_role: (data.author_role as RoleLevel) ?? 'agent',
          content: String(data.content ?? ''),
          sla_changed: Boolean(data.sla_changed),
          previous_sla_due_at: String(data.previous_sla_due_at ?? ''),
          new_sla_due_at: String(data.new_sla_due_at ?? ''),
          attachments: sanitizeAttachments(data.attachments),
          mentioned_user_ids: sanitizeIdArray(data.mentioned_user_ids),
          mentioned_team_ids: sanitizeIdArray(data.mentioned_team_ids),
          is_edited: Boolean(data.is_edited),
          last_edited_by: String(data.last_edited_by ?? ''),
          last_edited_by_name: String(data.last_edited_by_name ?? ''),
          last_edit_log_id: String(data.last_edit_log_id ?? ''),
          created_at: timestampToIso(data.created_at),
          updated_at: timestampToIso(data.updated_at),
        };
      });
      list.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
      onData(list);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch (wrapped) {
        onError(wrapped as Error);
      }
    }
  );
}

export async function fetchInternalNoteEditLogs(
  caseId: string,
  noteId: string
): Promise<InternalNoteEditLog[]> {
  const path = `cases/${caseId}/internal_notes/${noteId}/edit_logs`;
  const q = query(
    collection(db, 'cases', caseId, 'internal_notes', noteId, 'edit_logs'),
    where('case_id', '==', caseId),
    where('note_id', '==', noteId)
  );
  const snap = await getDocs(q).catch((err) => handleFirestoreError(err, OperationType.LIST, path));
  const logs: InternalNoteEditLog[] = snap.docs.map((d) => {
    const data = d.data();
    return {
      id: d.id,
      note_id: String(data.note_id ?? noteId),
      case_id: String(data.case_id ?? caseId),
      editor_id: String(data.editor_id ?? ''),
      editor_name: String(data.editor_name ?? ''),
      editor_role: (data.editor_role as RoleLevel) ?? 'agent',
      old_content: String(data.old_content ?? ''),
      new_content: String(data.new_content ?? ''),
      old_sla_due_at: String(data.old_sla_due_at ?? ''),
      new_sla_due_at: String(data.new_sla_due_at ?? ''),
      old_attachments_summary: data.old_attachments_summary
        ? String(data.old_attachments_summary)
        : undefined,
      new_attachments_summary: data.new_attachments_summary
        ? String(data.new_attachments_summary)
        : undefined,
      edited_at: timestampToIso(data.edited_at),
    };
  });
  logs.sort((a, b) => new Date(b.edited_at).getTime() - new Date(a.edited_at).getTime());
  return logs;
}

export function subscribeMyNoteNotifications(
  uid: string,
  onData: (notifications: NoteNotification[]) => void,
  onError: (err: Error) => void
): Unsubscribe {
  const path = `users/${uid}/note_notifications`;
  const q = query(collection(db, 'users', uid, 'note_notifications'), where('recipient_id', '==', uid));
  return onSnapshot(
    q,
    (snapshot) => {
      const list: NoteNotification[] = snapshot.docs.map((d) => {
        const data = d.data();
        return {
          id: d.id,
          recipient_id: String(data.recipient_id ?? uid),
          case_id: String(data.case_id ?? ''),
          note_id: String(data.note_id ?? d.id),
          case_no: String(data.case_no ?? ''),
          case_url: data.case_url ? String(data.case_url) : undefined,
          issue_summary: String(data.issue_summary ?? ''),
          author_id: String(data.author_id ?? ''),
          author_name: String(data.author_name ?? ''),
          author_role: (data.author_role as RoleLevel) ?? 'agent',
          note_preview: String(data.note_preview ?? ''),
          attachment_count: Math.max(0, Math.min(5, Math.round(Number(data.attachment_count ?? 0)))),
          notification_type: data.notification_type === 'mention' ? 'mention' : 'note',
          mentioned_team_name: data.mentioned_team_name
            ? String(data.mentioned_team_name)
            : undefined,
          is_read: Boolean(data.is_read),
          read_at: String(data.read_at ?? ''),
          created_at: timestampToIso(data.created_at),
        };
      });
      list.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
      onData(list);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch (wrapped) {
        onError(wrapped as Error);
      }
    }
  );
}

export async function markNoteNotificationRead(uid: string, notifId: string): Promise<void> {
  await updateDoc(doc(db, 'users', uid, 'note_notifications', notifId), {
    is_read: true,
    read_at: new Date().toISOString(),
  }).catch((err) =>
    handleFirestoreError(err, OperationType.UPDATE, `users/${uid}/note_notifications/${notifId}`)
  );
}

export async function markAllNoteNotificationsRead(
  uid: string,
  notifications: NoteNotification[]
): Promise<void> {
  const unread = notifications.filter((n) => !n.is_read);
  if (unread.length === 0) return;

  const readAt = new Date().toISOString();
  for (let i = 0; i < unread.length; i += 400) {
    const batch = writeBatch(db);
    for (const item of unread.slice(i, i + 400)) {
      batch.update(doc(db, 'users', uid, 'note_notifications', item.id), {
        is_read: true,
        read_at: readAt,
      });
    }
    await batch
      .commit()
      .catch((err) =>
        handleFirestoreError(err, OperationType.UPDATE, `users/${uid}/note_notifications`)
      );
  }
}

export async function clearReadNoteNotifications(
  uid: string,
  notifications: NoteNotification[]
): Promise<void> {
  const readItems = notifications.filter((n) => n.is_read);
  if (readItems.length === 0) return;

  for (let i = 0; i < readItems.length; i += 400) {
    const batch = writeBatch(db);
    for (const item of readItems.slice(i, i + 400)) {
      batch.delete(doc(db, 'users', uid, 'note_notifications', item.id));
    }
    await batch
      .commit()
      .catch((err) =>
        handleFirestoreError(err, OperationType.DELETE, `users/${uid}/note_notifications`)
      );
  }
}

async function filterActiveUserUids(
  candidateIds: string[],
  knownActiveUids?: Set<string>
): Promise<string[]> {
  const uniqueIds = Array.from(new Set(candidateIds));
  if (uniqueIds.length === 0) return [];

  const missingIds = uniqueIds.filter((uid) => !knownActiveUids?.has(uid));
  const resolvedSet = new Set<string>();
  for (const uid of uniqueIds) {
    if (knownActiveUids?.has(uid)) {
      resolvedSet.add(uid);
    }
  }

  if (missingIds.length > 5) {
    const usersSnap = await getDocs(
      query(collection(db, 'users'), where('is_active', '==', true))
    ).catch(() => null);
    if (usersSnap) {
      for (const d of usersSnap.docs) {
        const uid = d.id;
        if (uid && VALID_ID_RE.test(uid)) {
          resolvedSet.add(uid);
        }
      }
      return uniqueIds.filter((uid) => resolvedSet.has(uid));
    }
  }

  const checked = await Promise.all(
    missingIds.map(async (uid) => {
      try {
        const snap = await getDoc(doc(db, 'users', uid));
        return snap.exists() && snap.data()?.is_active === true ? uid : null;
      } catch {
        return null;
      }
    })
  );
  for (const uid of checked) {
    if (uid) resolvedSet.add(uid);
  }

  return uniqueIds.filter((uid) => resolvedSet.has(uid));
}

async function resolveActiveTeamMembers(
  teamIds: string[],
  excludeUid?: string
): Promise<{
  validTeamIds: string[];
  teamNameById: Map<string, string>;
  memberTeamByUid: Map<string, { teamId: string; teamName: string }>;
  activeUidSet: Set<string>;
}> {
  const uniqueTeamIds = Array.from(new Set(teamIds));
  const teamNameById = new Map<string, string>();
  const validTeamIds: string[] = [];
  const memberTeamByUid = new Map<string, { teamId: string; teamName: string }>();
  const activeUidSet = new Set<string>();

  if (uniqueTeamIds.length === 0) {
    return { validTeamIds, teamNameById, memberTeamByUid, activeUidSet };
  }

  const teamSnaps = await Promise.all(
    uniqueTeamIds.map(async (tid) => {
      try {
        const snap = await getDoc(doc(db, 'teams', tid));
        if (!snap.exists()) return null;
        const data = snap.data();
        if (data?.is_archived === true) return null;
        return { id: tid, name: String(data?.name ?? '').trim().slice(0, 80) };
      } catch {
        return null;
      }
    })
  );

  for (const t of teamSnaps) {
    if (!t || !t.name) continue;
    validTeamIds.push(t.id);
    teamNameById.set(t.id, t.name);
  }

  if (validTeamIds.length > 0) {
    const usersSnap = await getDocs(
      query(collection(db, 'users'), where('is_active', '==', true))
    ).catch(() => null);
    if (usersSnap) {
      for (const d of usersSnap.docs) {
        const data = d.data();
        const uid = d.id;
        if (!uid || !VALID_ID_RE.test(uid)) continue;
        activeUidSet.add(uid);
        if (uid === excludeUid) continue;
        const tid = String(data.team_id ?? '');
        const tName = teamNameById.get(tid);
        if (tName && !memberTeamByUid.has(uid)) {
          memberTeamByUid.set(uid, { teamId: tid, teamName: tName });
        }
      }
    }
  }

  return { validTeamIds, teamNameById, memberTeamByUid, activeUidSet };
}

async function collectInternalNoteNotificationRecipients(
  caseItem: CaseItem,
  authorUid: string,
  extraMentionUids: string[] = [],
  extraMentionTeamIds: string[] = [],
  freshCaseData?: Record<string, unknown> | null
): Promise<string[]> {
  const candidateIds = new Set<string>();
  const candidateTeamIds = new Set<string>();
  const addCandidate = (uid: unknown) => {
    if (typeof uid !== 'string') return;
    const trimmed = uid.trim();
    if (!trimmed || trimmed === authorUid || !VALID_ID_RE.test(trimmed)) return;
    candidateIds.add(trimmed);
  };
  const addTeamCandidate = (tid: unknown) => {
    if (typeof tid !== 'string') return;
    const trimmed = tid.trim();
    if (!trimmed || !VALID_ID_RE.test(trimmed)) return;
    candidateTeamIds.add(trimmed);
  };

  addCandidate(freshCaseData?.created_by ?? caseItem.created_by);
  addCandidate(freshCaseData?.assignee_id ?? caseItem.assignee_id);
  for (const mUid of caseItem.mentioned_user_ids ?? []) {
    addCandidate(mUid);
  }
  if (Array.isArray(freshCaseData?.mentioned_user_ids)) {
    for (const mUid of freshCaseData.mentioned_user_ids) {
      addCandidate(mUid);
    }
  }
  for (const mUid of extraMentionUids) {
    addCandidate(mUid);
  }
  for (const mTid of caseItem.mentioned_team_ids ?? []) {
    addTeamCandidate(mTid);
  }
  if (Array.isArray(freshCaseData?.mentioned_team_ids)) {
    for (const mTid of freshCaseData.mentioned_team_ids) {
      addTeamCandidate(mTid);
    }
  }
  for (const mTid of extraMentionTeamIds) {
    addTeamCandidate(mTid);
  }

  const [notesSnap, escLogsSnap] = await Promise.all([
    getDocs(
      query(collection(db, 'cases', caseItem.id, 'internal_notes'), where('case_id', '==', caseItem.id))
    ).catch(() => null),
    getDocs(
      query(collection(db, 'cases', caseItem.id, 'escalation_logs'), where('case_id', '==', caseItem.id))
    ).catch(() => null),
  ]);

  if (notesSnap) {
    for (const d of notesSnap.docs) {
      const data = d.data();
      addCandidate(data.author_id);
      addCandidate(data.last_edited_by);
      if (Array.isArray(data.mentioned_user_ids)) {
        for (const mUid of data.mentioned_user_ids) {
          addCandidate(mUid);
        }
      }
      if (Array.isArray(data.mentioned_team_ids)) {
        for (const mTid of data.mentioned_team_ids) {
          addTeamCandidate(mTid);
        }
      }
    }
  }

  if (escLogsSnap) {
    for (const d of escLogsSnap.docs) {
      const data = d.data();
      addCandidate(data.from_user_id);
      addCandidate(data.to_user_id);
    }
  }

  let knownActiveUids: Set<string> | undefined;
  if (candidateTeamIds.size > 0) {
    const teamResult = await resolveActiveTeamMembers(Array.from(candidateTeamIds), authorUid);
    knownActiveUids = teamResult.activeUidSet;
    for (const uid of teamResult.memberTeamByUid.keys()) {
      addCandidate(uid);
    }
  }

  return filterActiveUserUids(Array.from(candidateIds), knownActiveUids);
}

async function commitNoteNotificationsInChunks(
  recipientUids: string[],
  buildPayload: (recipientUid: string) => {
    notifId: string;
    data: Record<string, unknown>;
  },
  errorPath: string
): Promise<void> {
  // Chunk at 4 recipients per batch so Firestore rules' 20 document-access limit per batch is never exceeded
  const CHUNK_SIZE = 4;
  for (let i = 0; i < recipientUids.length; i += CHUNK_SIZE) {
    const chunk = recipientUids.slice(i, i + CHUNK_SIZE);
    const notifBatch = writeBatch(db);
    for (const recipientUid of chunk) {
      const { notifId, data } = buildPayload(recipientUid);
      notifBatch.set(doc(db, 'users', recipientUid, 'note_notifications', notifId), data);
    }
    await notifBatch
      .commit()
      .catch((err) => handleFirestoreError(err, OperationType.WRITE, errorPath));
  }
}

async function resolveUserNameMap(uids: string[]): Promise<Map<string, string>> {
  const unique = Array.from(new Set(uids.filter((id) => VALID_ID_RE.test(id))));
  const map = new Map<string, string>();
  if (unique.length === 0) return map;
  const snaps = await Promise.all(
    unique.map((uid) => getDoc(doc(db, 'users', uid)).catch(() => null))
  );
  for (const snap of snaps) {
    if (snap?.exists()) {
      const d = snap.data();
      const name = String(d?.display_name ?? d?.username ?? snap.id).trim().slice(0, 120);
      if (name) map.set(snap.id, name);
    }
  }
  return map;
}

async function resolveTeamNameMap(teamIds: string[]): Promise<Map<string, string>> {
  const unique = Array.from(new Set(teamIds.filter((id) => VALID_ID_RE.test(id))));
  const map = new Map<string, string>();
  if (unique.length === 0) return map;
  const snaps = await Promise.all(
    unique.map((tid) => getDoc(doc(db, 'teams', tid)).catch(() => null))
  );
  for (const snap of snaps) {
    if (snap?.exists()) {
      const d = snap.data();
      const name = String(d?.name ?? snap.id).trim().slice(0, 80);
      if (name) map.set(snap.id, name);
    }
  }
  return map;
}

function formatMentionListText(ids: string[], nameMap: Map<string, string>): string {
  if (ids.length === 0) return '(ไม่มี)';
  return ids.map((id) => `@${nameMap.get(id) ?? id}`).join(', ');
}

export async function createInternalNoteDoc(
  currentUser: UserPublic,
  caseItem: CaseItem,
  input: {
    content: string;
    adjustSla: boolean;
    newSlaDueAt?: string;
    attachments?: NoteAttachment[];
    mentionedUserIds?: string[];
    mentionedTeamIds?: string[];
  }
): Promise<void> {
  const content = input.content.trim().slice(0, 2000);
  const attachments = sanitizeAttachments(input.attachments ?? []);
  if (!content && attachments.length === 0) {
    throw new Error('กรุณากรอกข้อความ Internal Note หรือแนบไฟล์อย่างน้อย 1 รายการ');
  }

  let prevSla = '';
  let nextSla = '';
  if (input.adjustSla) {
    prevSla = normalizeSlaDateTimeInput(caseItem.sla_due_at) || caseItem.sla_due_at.slice(0, 64);
    nextSla = normalizeSlaDateTimeInput(input.newSlaDueAt ?? '');
    if (nextSla.length < 10) {
      throw new Error('กรุณาระบุวันและเวลาครบกำหนด SLA ใหม่ให้ถูกต้อง');
    }
    if (nextSla === prevSla) {
      throw new Error('วันและเวลาครบกำหนด SLA ใหม่ต้องแตกต่างจากเดิม');
    }
  }

  const activeUid = auth.currentUser?.uid;
  if (!activeUid) {
    throw new Error('สิทธิ์เข้าสู่ระบบหมดอายุ กรุณาเข้าสู่ระบบใหม่อีกครั้ง');
  }

  const rawMentions = sanitizeIdArray(input.mentionedUserIds).filter((uid) => uid !== activeUid);
  const rawTeamMentions = sanitizeIdArray(input.mentionedTeamIds);

  const [authUser, freshCaseSnap, activeMentionUids, teamMentionResolution] = await Promise.all([
    fetchAuthoritativeUserProfile(activeUid, currentUser),
    getDocFromServer(doc(db, 'cases', caseItem.id)).catch(() =>
      getDoc(doc(db, 'cases', caseItem.id)).catch(() => null)
    ),
    rawMentions.length > 0 ? filterActiveUserUids(rawMentions) : Promise.resolve([]),
    resolveActiveTeamMembers(rawTeamMentions, activeUid),
  ]);

  const freshCaseData = freshCaseSnap?.exists()
    ? (freshCaseSnap.data() as Record<string, unknown>)
    : null;
  const activeTeamIds = teamMentionResolution.validTeamIds;
  const mentionSet = new Set(activeMentionUids);

  const [recipientUids, mentionUserNameMap] = await Promise.all([
    collectInternalNoteNotificationRecipients(
      caseItem,
      authUser.uid,
      activeMentionUids,
      activeTeamIds,
      freshCaseData
    ),
    resolveUserNameMap(activeMentionUids),
  ]);

  const noteRef = doc(collection(db, 'cases', caseItem.id, 'internal_notes'));
  const noteBatch = writeBatch(db);
  const safeAuthorName =
    authUser.display_name.trim().slice(0, 120) ||
    authUser.username?.trim().slice(0, 120) ||
    'ผู้ใช้งาน';

  noteBatch.set(noteRef, {
    id: noteRef.id,
    case_id: caseItem.id,
    author_id: authUser.uid,
    author_name: safeAuthorName,
    author_role: authUser.role,
    content,
    sla_changed: input.adjustSla,
    previous_sla_due_at: prevSla,
    new_sla_due_at: nextSla,
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(activeMentionUids.length > 0 ? { mentioned_user_ids: activeMentionUids } : {}),
    ...(activeTeamIds.length > 0 ? { mentioned_team_ids: activeTeamIds } : {}),
    is_edited: false,
    last_edited_by: '',
    last_edited_by_name: '',
    last_edit_log_id: '',
    created_at: serverTimestamp(),
    updated_at: serverTimestamp(),
  });

  const { merged: mergedCaseMentions, added: caseMentionsAdded } = mergeCaseMentionIds(
    freshCaseData?.mentioned_user_ids,
    caseItem.mentioned_user_ids,
    activeMentionUids
  );

  const { merged: mergedCaseTeamMentions, added: caseTeamMentionsAdded } = mergeCaseMentionIds(
    freshCaseData?.mentioned_team_ids,
    caseItem.mentioned_team_ids,
    activeTeamIds
  );

  if (input.adjustSla || caseMentionsAdded || caseTeamMentionsAdded) {
    noteBatch.update(doc(db, 'cases', caseItem.id), {
      ...(input.adjustSla ? { sla_due_at: nextSla } : {}),
      ...(caseMentionsAdded ? { mentioned_user_ids: mergedCaseMentions } : {}),
      ...(caseTeamMentionsAdded ? { mentioned_team_ids: mergedCaseTeamMentions } : {}),
      updated_at: serverTimestamp(),
    });
  }

  const noteActivityChanges: CaseActivityChangeItem[] = [];
  if (input.adjustSla) {
    noteActivityChanges.push({
      field: 'sla_due_at',
      label: 'ปรับกำหนด SLA',
      old_value: prevSla,
      new_value: nextSla,
    });
  }
  if (attachments.length > 0) {
    noteActivityChanges.push({
      field: 'attachments',
      label: 'ไฟล์แนบ',
      old_value: '',
      new_value: summarizeAttachments(attachments),
    });
  }
  if (activeTeamIds.length > 0) {
    noteActivityChanges.push({
      field: 'mentioned_team_ids',
      label: 'แท็กทีม',
      old_value: '',
      new_value: formatMentionListText(activeTeamIds, teamMentionResolution.teamNameById),
    });
  }
  if (activeMentionUids.length > 0) {
    noteActivityChanges.push({
      field: 'mentioned_user_ids',
      label: 'แท็กผู้ร่วมงาน',
      old_value: '',
      new_value: formatMentionListText(activeMentionUids, mentionUserNameMap),
    });
  }

  queueCaseActivityLog(noteBatch, caseItem.id, {
    actionType: 'note_created',
    actor: { ...authUser, display_name: safeAuthorName },
    title: input.adjustSla ? 'บันทึก Internal Note พร้อมปรับ SLA' : 'บันทึก Internal Note',
    summary: content || `แนบไฟล์ ${attachments.length} รายการ`,
    changes: noteActivityChanges,
    sourceRefId: noteRef.id,
  });

  // Step 1: Commit internal note, activity log & case update first
  await noteBatch
    .commit()
    .catch((err) => handleFirestoreError(err, OperationType.WRITE, `cases/${caseItem.id}/internal_notes`));

  // Step 2: Dispatch team webhook notifications best-effort (non-blocking)
  {
    const resolvedCaseUrlForWebhook =
      resolveCaseLinkDisplay(caseItem.case_no, caseItem.case_url).url ?? '';
    const webhookNotePreview = (
      content || (attachments.length > 0 ? `แนบไฟล์ ${attachments.length} รายการ` : '')
    ).slice(0, 400);
    const resolvedCaseNoForWebhook = caseItem.case_no.trim().slice(0, 200) || caseItem.id;
    const resolvedSummaryForWebhook = caseItem.issue_summary.trim().slice(0, 300);
    const resolvedSlaRaw = input.adjustSla
      ? nextSla
      : normalizeSlaDateTimeInput(caseItem.sla_due_at) || caseItem.sla_due_at;
    const resolvedSlaForWebhook = formatSlaWebhookText(resolvedSlaRaw).slice(0, 64);
    const ownerTeamId = String(freshCaseData?.team_id ?? caseItem.team_id ?? '').trim();

    void (async () => {
      const targetTeamSet = new Set<string>(activeTeamIds);
      if (activeMentionUids.length > 0) {
        const userSnaps = await Promise.all(
          activeMentionUids.map((uid) => getDoc(doc(db, 'users', uid)).catch(() => null))
        );
        for (const snap of userSnaps) {
          if (snap?.exists()) {
            const tid = String(snap.data()?.team_id ?? '').trim();
            if (tid && VALID_ID_RE.test(tid)) targetTeamSet.add(tid);
          }
        }
      }
      if (targetTeamSet.size > 0) {
        await dispatchTeamWebhook({
          eventType: 'mention',
          teamIds: Array.from(targetTeamSet),
          caseId: caseItem.id,
          caseNo: resolvedCaseNoForWebhook,
          caseUrl: resolvedCaseUrlForWebhook,
          issueSummary: resolvedSummaryForWebhook,
          slaDueAt: resolvedSlaForWebhook,
          actorName: safeAuthorName,
          notePreview: webhookNotePreview,
          dedupKey: `mention:${noteRef.id}`,
        });
      }
      if (ownerTeamId && VALID_ID_RE.test(ownerTeamId) && !targetTeamSet.has(ownerTeamId)) {
        await dispatchTeamWebhook({
          eventType: 'note_added',
          teamIds: [ownerTeamId],
          caseId: caseItem.id,
          caseNo: resolvedCaseNoForWebhook,
          caseUrl: resolvedCaseUrlForWebhook,
          issueSummary: resolvedSummaryForWebhook,
          slaDueAt: resolvedSlaForWebhook,
          actorName: safeAuthorName,
          notePreview: webhookNotePreview,
          extraInfo: input.adjustSla
            ? `${safeAuthorName} บันทึก Internal Note พร้อมปรับ SLA เป็น ${formatSlaWebhookText(nextSla)} ในเคส ${resolvedCaseNoForWebhook}`
            : `${safeAuthorName} บันทึก Internal Note ใหม่ในเคส ${resolvedCaseNoForWebhook}`,
          dedupKey: `note_added:${noteRef.id}`,
        });
      }
    })();
  }

  // Step 3: Fan out bell notifications in safe chunks of 4 recipients per batch
  if (recipientUids.length > 0) {
    const safeCaseNo = caseItem.case_no.trim().slice(0, MAX_CASE_LINK_LENGTH) || caseItem.id;
    const resolvedCaseUrl = resolveCaseLinkDisplay(caseItem.case_no, caseItem.case_url).url;
    const safeIssueSummary = caseItem.issue_summary.trim().slice(0, 300) || safeCaseNo.slice(0, 300);
    const notePreview = (
      content || (attachments.length > 0 ? `แนบไฟล์ ${attachments.length} รายการ` : '')
    ).slice(0, 300);

    try {
      await commitNoteNotificationsInChunks(
        recipientUids,
        (recipientUid) => {
          const isDirectMention = mentionSet.has(recipientUid);
          const teamMention = !isDirectMention
            ? teamMentionResolution.memberTeamByUid.get(recipientUid)
            : undefined;
          const isMention = isDirectMention || Boolean(teamMention);

          return {
            notifId: noteRef.id,
            data: {
              id: noteRef.id,
              recipient_id: recipientUid,
              case_id: caseItem.id,
              note_id: noteRef.id,
              case_no: safeCaseNo,
              ...(resolvedCaseUrl ? { case_url: resolvedCaseUrl.slice(0, MAX_CASE_LINK_LENGTH) } : {}),
              issue_summary: safeIssueSummary,
              author_id: authUser.uid,
              author_name: safeAuthorName,
              author_role: authUser.role,
              note_preview: notePreview,
              attachment_count: attachments.length,
              notification_type: isMention ? 'mention' : 'note',
              ...(teamMention ? { mentioned_team_name: teamMention.teamName.slice(0, 80) } : {}),
              is_read: false,
              read_at: '',
              created_at: serverTimestamp(),
            },
          };
        },
        `cases/${caseItem.id}/internal_notes/${noteRef.id}/notifications`
      );
    } catch {
      throw new InternalNoteNotificationError(
        'บันทึก Internal Note เรียบร้อยแล้ว แต่ไม่สามารถส่งแจ้งเตือนกระดิ่งได้ครบทุกผู้รับ'
      );
    }
  }
}

export async function updateInternalNoteDoc(
  currentUser: UserPublic,
  caseItem: CaseItem,
  note: InternalNote,
  input: {
    content: string;
    newSlaDueAt?: string;
    attachments?: NoteAttachment[];
    mentionedUserIds?: string[];
    mentionedTeamIds?: string[];
  }
): Promise<void> {
  const content = input.content.trim().slice(0, 2000);
  const oldAttachments = sanitizeAttachments(note.attachments ?? []);
  const nextAttachments =
    input.attachments !== undefined ? sanitizeAttachments(input.attachments) : oldAttachments;
  const activeUid = auth.currentUser?.uid;
  if (!activeUid) {
    throw new Error('สิทธิ์เข้าสู่ระบบหมดอายุ กรุณาเข้าสู่ระบบใหม่อีกครั้ง');
  }

  const oldMentions = sanitizeIdArray(note.mentioned_user_ids);
  const rawNextMentions =
    input.mentionedUserIds !== undefined
      ? sanitizeIdArray(input.mentionedUserIds).filter((uid) => uid !== activeUid)
      : oldMentions;

  const oldTeamMentions = sanitizeIdArray(note.mentioned_team_ids);
  const rawNextTeamMentions =
    input.mentionedTeamIds !== undefined
      ? sanitizeIdArray(input.mentionedTeamIds)
      : oldTeamMentions;

  const oldTeamSet = new Set(oldTeamMentions);
  const newlyMentionedTeamIds = rawNextTeamMentions.filter((tid) => !oldTeamSet.has(tid));

  const [authUser, freshCaseSnap, nextMentions, teamValidationResult, newlyMentionedTeamResolution] =
    await Promise.all([
      fetchAuthoritativeUserProfile(activeUid, currentUser),
      getDocFromServer(doc(db, 'cases', caseItem.id)).catch(() =>
        getDoc(doc(db, 'cases', caseItem.id)).catch(() => null)
      ),
      input.mentionedUserIds !== undefined && rawNextMentions.length > 0
        ? filterActiveUserUids(rawNextMentions)
        : Promise.resolve(rawNextMentions),
      input.mentionedTeamIds !== undefined && rawNextTeamMentions.length > 0
        ? resolveActiveTeamMembers(rawNextTeamMentions, activeUid)
        : Promise.resolve(null),
      newlyMentionedTeamIds.length > 0
        ? resolveActiveTeamMembers(newlyMentionedTeamIds, activeUid)
        : Promise.resolve(null),
    ]);

  const freshCaseData = freshCaseSnap?.exists()
    ? (freshCaseSnap.data() as Record<string, unknown>)
    : null;
  const nextTeamMentions = teamValidationResult
    ? teamValidationResult.validTeamIds
    : rawNextTeamMentions;

  if (!content && nextAttachments.length === 0) {
    throw new Error('กรุณากรอกข้อความ Internal Note หรือแนบไฟล์อย่างน้อย 1 รายการ');
  }

  const nextSla = note.sla_changed
    ? normalizeSlaDateTimeInput(input.newSlaDueAt ?? note.new_sla_due_at)
    : '';
  if (note.sla_changed && nextSla.length < 10) {
    throw new Error('กรุณาระบุวันและเวลาครบกำหนด SLA ให้ถูกต้อง');
  }

  const attachmentsChanged =
    JSON.stringify(oldAttachments) !== JSON.stringify(nextAttachments);
  const mentionsChanged = JSON.stringify(oldMentions) !== JSON.stringify(nextMentions);
  const teamMentionsChanged =
    JSON.stringify(oldTeamMentions) !== JSON.stringify(nextTeamMentions);

  if (
    content === note.content &&
    nextSla === note.new_sla_due_at &&
    !attachmentsChanged &&
    !mentionsChanged &&
    !teamMentionsChanged
  ) {
    throw new Error('ไม่มีการเปลี่ยนแปลงข้อมูลสำหรับบันทึก');
  }

  const logRef = doc(collection(db, 'cases', caseItem.id, 'internal_notes', note.id, 'edit_logs'));
  const noteRef = doc(db, 'cases', caseItem.id, 'internal_notes', note.id);
  const editBatch = writeBatch(db);
  const safeEditorName =
    authUser.display_name.trim().slice(0, 120) ||
    authUser.username?.trim().slice(0, 120) ||
    'ผู้ใช้งาน';

  editBatch.set(logRef, {
    id: logRef.id,
    note_id: note.id,
    case_id: caseItem.id,
    editor_id: authUser.uid,
    editor_name: safeEditorName,
    editor_role: authUser.role,
    old_content: note.content,
    new_content: content,
    old_sla_due_at: note.new_sla_due_at,
    new_sla_due_at: nextSla,
    ...(attachmentsChanged
      ? {
          old_attachments_summary: summarizeAttachments(oldAttachments),
          new_attachments_summary: summarizeAttachments(nextAttachments),
        }
      : {}),
    edited_at: serverTimestamp(),
  });

  editBatch.update(noteRef, {
    content,
    new_sla_due_at: nextSla,
    ...(attachmentsChanged ? { attachments: nextAttachments } : {}),
    ...(mentionsChanged ? { mentioned_user_ids: nextMentions } : {}),
    ...(teamMentionsChanged ? { mentioned_team_ids: nextTeamMentions } : {}),
    is_edited: true,
    last_edited_by: authUser.uid,
    last_edited_by_name: safeEditorName,
    last_edit_log_id: logRef.id,
    updated_at: serverTimestamp(),
  });

  const { merged: mergedCaseMentions, added: caseMentionsAdded } = mergeCaseMentionIds(
    freshCaseData?.mentioned_user_ids,
    caseItem.mentioned_user_ids,
    nextMentions
  );

  const { merged: mergedCaseTeamMentions, added: caseTeamMentionsAdded } = mergeCaseMentionIds(
    freshCaseData?.mentioned_team_ids,
    caseItem.mentioned_team_ids,
    nextTeamMentions
  );

  const slaEdited = note.sla_changed && nextSla !== note.new_sla_due_at;

  if (slaEdited || caseMentionsAdded || caseTeamMentionsAdded) {
    editBatch.update(doc(db, 'cases', caseItem.id), {
      ...(slaEdited ? { sla_due_at: nextSla } : {}),
      ...(caseMentionsAdded ? { mentioned_user_ids: mergedCaseMentions } : {}),
      ...(caseTeamMentionsAdded ? { mentioned_team_ids: mergedCaseTeamMentions } : {}),
      updated_at: serverTimestamp(),
    });
  }

  const editActivityChanges: CaseActivityChangeItem[] = [];
  if (content !== note.content) {
    editActivityChanges.push({
      field: 'content',
      label: 'ข้อความ Note',
      old_value: note.content || '(ไม่มีข้อความ)',
      new_value: content || '(ไม่มีข้อความ)',
    });
  }
  if (note.sla_changed && nextSla !== note.new_sla_due_at) {
    editActivityChanges.push({
      field: 'sla_due_at',
      label: 'วันครบกำหนด SLA',
      old_value: note.new_sla_due_at,
      new_value: nextSla,
    });
  }
  if (attachmentsChanged) {
    editActivityChanges.push({
      field: 'attachments',
      label: 'ไฟล์แนบ Note',
      old_value: summarizeAttachments(oldAttachments),
      new_value: summarizeAttachments(nextAttachments),
    });
  }
  if (teamMentionsChanged) {
    const teamMap = await resolveTeamNameMap([...oldTeamMentions, ...nextTeamMentions]);
    editActivityChanges.push({
      field: 'mentioned_team_ids',
      label: 'แท็กทีม',
      old_value: formatMentionListText(oldTeamMentions, teamMap),
      new_value: formatMentionListText(nextTeamMentions, teamMap),
    });
  }
  if (mentionsChanged) {
    const userMap = await resolveUserNameMap([...oldMentions, ...nextMentions]);
    editActivityChanges.push({
      field: 'mentioned_user_ids',
      label: 'แท็กผู้ร่วมงาน',
      old_value: formatMentionListText(oldMentions, userMap),
      new_value: formatMentionListText(nextMentions, userMap),
    });
  }

  queueCaseActivityLog(editBatch, caseItem.id, {
    actionType: 'note_edited',
    actor: { ...authUser, display_name: safeEditorName },
    title: 'แก้ไขข้อมูล Internal Note',
    summary:
      editActivityChanges.length > 0
        ? `อัปเดต ${editActivityChanges.map((c) => c.label).join(', ')} (Note เดิมของ ${note.author_name})`
        : `อัปเดต Internal Note ของ ${note.author_name}`,
    changes: editActivityChanges,
    sourceRefId: logRef.id,
  });

  // Step 1: Commit note edit, edit log, activity log, and case update
  await editBatch
    .commit()
    .catch((err) =>
      handleFirestoreError(err, OperationType.UPDATE, `cases/${caseItem.id}/internal_notes/${note.id}`)
    );

  // Step 2: Notify any newly @Mentioned colleagues (individual or via newly @Mentioned team) in chunks of 4
  const oldMentionSet = new Set(oldMentions);
  const newlyMentioned = nextMentions.filter(
    (uid) => uid !== authUser.uid && !oldMentionSet.has(uid)
  );
  const newlyMentionedSet = new Set(newlyMentioned);
  const teamNotifyTargets = new Map<string, string>();
  if (newlyMentionedTeamResolution) {
    for (const [uid, info] of newlyMentionedTeamResolution.memberTeamByUid.entries()) {
      if (uid !== authUser.uid && !newlyMentionedSet.has(uid)) {
        teamNotifyTargets.set(uid, info.teamName);
      }
    }
  }

  const allEditMentionTargets = Array.from(
    new Set([...newlyMentioned, ...Array.from(teamNotifyTargets.keys())])
  );

  const validNewlyMentionedTeamIds = newlyMentionedTeamResolution?.validTeamIds ?? [];
  if (validNewlyMentionedTeamIds.length > 0 || newlyMentioned.length > 0) {
    const resolvedCaseUrlForWebhook =
      resolveCaseLinkDisplay(caseItem.case_no, caseItem.case_url).url ?? '';
    const webhookNotePreview = (
      content || (nextAttachments.length > 0 ? `แนบไฟล์ ${nextAttachments.length} รายการ` : '')
    ).slice(0, 400);
    void (async () => {
      const targetTeamSet = new Set<string>(validNewlyMentionedTeamIds);
      if (newlyMentioned.length > 0) {
        const userSnaps = await Promise.all(
          newlyMentioned.map((uid) => getDoc(doc(db, 'users', uid)).catch(() => null))
        );
        for (const snap of userSnaps) {
          if (snap?.exists()) {
            const tid = String(snap.data()?.team_id ?? '').trim();
            if (tid && VALID_ID_RE.test(tid)) targetTeamSet.add(tid);
          }
        }
      }
      if (targetTeamSet.size > 0) {
        await dispatchTeamWebhook({
          eventType: 'mention',
          teamIds: Array.from(targetTeamSet),
          caseId: caseItem.id,
          caseNo: caseItem.case_no.trim().slice(0, 200) || caseItem.id,
          caseUrl: resolvedCaseUrlForWebhook,
          issueSummary: caseItem.issue_summary.trim().slice(0, 300),
          slaDueAt: formatSlaWebhookText(
            nextSla || normalizeSlaDateTimeInput(caseItem.sla_due_at) || caseItem.sla_due_at
          ).slice(0, 64),
          actorName: safeEditorName,
          notePreview: webhookNotePreview,
          dedupKey: `mention_edit:${note.id}:${logRef.id}`,
        });
      }
    })();
  }

  let notificationWarning: InternalNoteNotificationError | null = null;
  if (allEditMentionTargets.length > 0) {
    const safeCaseNo = caseItem.case_no.trim().slice(0, MAX_CASE_LINK_LENGTH) || caseItem.id;
    const resolvedCaseUrl = resolveCaseLinkDisplay(caseItem.case_no, caseItem.case_url).url;
    const safeIssueSummary = caseItem.issue_summary.trim().slice(0, 300) || safeCaseNo.slice(0, 300);
    const notePreview = (
      content || (nextAttachments.length > 0 ? `แนบไฟล์ ${nextAttachments.length} รายการ` : '')
    ).slice(0, 300);
    const editNotifId = `${note.id}_m_${logRef.id}`.slice(0, 128);

    try {
      await commitNoteNotificationsInChunks(
        allEditMentionTargets,
        (recipientUid) => {
          const teamName = teamNotifyTargets.get(recipientUid);
          return {
            notifId: editNotifId,
            data: {
              id: editNotifId,
              recipient_id: recipientUid,
              case_id: caseItem.id,
              note_id: note.id,
              case_no: safeCaseNo,
              ...(resolvedCaseUrl ? { case_url: resolvedCaseUrl.slice(0, MAX_CASE_LINK_LENGTH) } : {}),
              issue_summary: safeIssueSummary,
              author_id: authUser.uid,
              author_name: safeEditorName,
              author_role: authUser.role,
              note_preview: notePreview,
              attachment_count: nextAttachments.length,
              notification_type: 'mention',
              ...(teamName ? { mentioned_team_name: teamName.slice(0, 80) } : {}),
              is_read: false,
              read_at: '',
              created_at: serverTimestamp(),
            },
          };
        },
        `cases/${caseItem.id}/internal_notes/${note.id}/notifications`
      );
    } catch {
      notificationWarning = new InternalNoteNotificationError(
        'บันทึกการแก้ไข Internal Note เรียบร้อยแล้ว แต่ไม่สามารถส่งแจ้งเตือนกระดิ่งได้ครบทุกผู้รับ'
      );
    }
  }

  // Clean up any removed attachments from backend storage after edit commits
  if (attachmentsChanged) {
    const nextIds = new Set(nextAttachments.map((a) => a.id));
    for (const prev of oldAttachments) {
      if (!nextIds.has(prev.id)) {
        void deleteServerAttachment(caseItem.id, prev.id);
      }
    }
  }

  if (notificationWarning) {
    throw notificationWarning;
  }
}

export async function deleteInternalNoteDoc(
  currentUser: UserPublic,
  caseId: string,
  note: InternalNote
): Promise<void> {
  const activeUid = auth.currentUser?.uid;
  if (!activeUid) {
    throw new Error('สิทธิ์เข้าสู่ระบบหมดอายุ กรุณาเข้าสู่ระบบใหม่อีกครั้ง');
  }
  const authUser = await fetchAuthoritativeUserProfile(activeUid, currentUser);
  if (authUser.role !== 'admin') {
    throw new Error('อนุญาตเฉพาะผู้ดูแลระบบ (Admin) เท่านั้นที่สามารถลบ Internal Note ได้');
  }

  const logsSnap = await getDocs(
    query(
      collection(db, 'cases', caseId, 'internal_notes', note.id, 'edit_logs'),
      where('case_id', '==', caseId),
      where('note_id', '==', note.id)
    )
  ).catch((err) =>
    handleFirestoreError(err, OperationType.LIST, `cases/${caseId}/internal_notes/${note.id}/edit_logs`)
  );

  const attachments = sanitizeAttachments(note.attachments ?? []);
  const batch = writeBatch(db);
  for (const logDoc of logsSnap.docs) {
    batch.delete(logDoc.ref);
  }
  batch.delete(doc(db, 'cases', caseId, 'internal_notes', note.id));

  const snapshotChanges: CaseActivityChangeItem[] = [
    {
      field: 'content',
      label: 'ข้อความ Note เดิม',
      old_value: note.content || '(ไม่มีข้อความ)',
      new_value: '(ถูกลบออกจากแท็บ Note โดย Admin)',
    },
  ];
  if (note.sla_changed && note.previous_sla_due_at && note.new_sla_due_at) {
    snapshotChanges.push({
      field: 'sla_due_at',
      label: 'SLA ที่เคยปรับใน Note',
      old_value: note.previous_sla_due_at,
      new_value: note.new_sla_due_at,
    });
  }
  if (attachments.length > 0) {
    snapshotChanges.push({
      field: 'attachments',
      label: 'ไฟล์แนบใน Note เดิม',
      old_value: summarizeAttachments(attachments),
      new_value: '(ถูกลบพร้อม Note)',
    });
  }

  const summaryParts = [
    `ผู้เขียนเดิม: ${note.author_name} (${note.author_role})`,
    ...(logsSnap.docs.length > 0 ? [`ประวัติแก้ไขก่อนหน้าของ Note นี้ยังอยู่ใน History (${logsSnap.docs.length} ครั้ง)`] : []),
  ];

  queueCaseActivityLog(batch, caseId, {
    actionType: 'note_deleted',
    actor: authUser,
    title: 'ลบ Internal Note (เก็บข้อมูลเดิมไว้ตรวจสอบย้อนหลัง)',
    summary: summaryParts.join(' · '),
    changes: snapshotChanges,
    sourceRefId: note.id,
  });

  await batch
    .commit()
    .catch((err) =>
      handleFirestoreError(err, OperationType.DELETE, `cases/${caseId}/internal_notes/${note.id}`)
    );

  for (const att of attachments) {
    void deleteServerAttachment(caseId, att.id);
  }
}

// ==================== CASE ESCALATION & HISTORY ====================

function mapEscalationDoc(id: string, data: Record<string, unknown>): CaseEscalation {
  return {
    id,
    case_id: String(data.case_id ?? ''),
    case_no: String(data.case_no ?? ''),
    case_url: data.case_url ? String(data.case_url) : undefined,
    shop_id: String(data.shop_id ?? ''),
    issue_summary: String(data.issue_summary ?? ''),
    details_preview: String(data.details_preview ?? ''),
    sla_due_at: String(data.sla_due_at ?? ''),
    from_user_id: String(data.from_user_id ?? ''),
    from_user_name: String(data.from_user_name ?? ''),
    from_team_id: String(data.from_team_id ?? ''),
    from_team_name: String(data.from_team_name ?? ''),
    to_user_id: String(data.to_user_id ?? ''),
    to_user_name: String(data.to_user_name ?? ''),
    to_team_id: String(data.to_team_id ?? ''),
    to_team_name: String(data.to_team_name ?? ''),
    note: String(data.note ?? ''),
    status: (data.status as EscalationStatus) ?? 'pending',
    reject_reason: String(data.reject_reason ?? ''),
    sender_ack_done: Boolean(data.sender_ack_done),
    created_at: timestampToIso(data.created_at),
    updated_at: timestampToIso(data.updated_at),
  };
}

export function subscribeIncomingEscalations(
  uid: string,
  onData: (items: CaseEscalation[]) => void,
  onError: (err: Error) => void
): Unsubscribe {
  const path = 'case_escalations';
  const q = query(collection(db, path), where('to_user_id', '==', uid));
  return onSnapshot(
    q,
    (snapshot) => {
      const pending = snapshot.docs
        .map((d) => mapEscalationDoc(d.id, d.data()))
        .filter((item) => item.status === 'pending')
        .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
      onData(pending);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch (wrapped) {
        onError(wrapped as Error);
      }
    }
  );
}

export function subscribeRejectedOutgoingEscalations(
  uid: string,
  onData: (items: CaseEscalation[]) => void,
  onError: (err: Error) => void
): Unsubscribe {
  const path = 'case_escalations';
  const q = query(collection(db, path), where('from_user_id', '==', uid));
  return onSnapshot(
    q,
    (snapshot) => {
      const rejected = snapshot.docs
        .map((d) => mapEscalationDoc(d.id, d.data()))
        .filter((item) => item.status === 'rejected' && !item.sender_ack_done)
        .sort((a, b) => new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime());
      onData(rejected);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch (wrapped) {
        onError(wrapped as Error);
      }
    }
  );
}

export function subscribeCaseEscalationLogs(
  caseId: string,
  onData: (logs: CaseEscalationLog[]) => void,
  onError: (err: Error) => void
): Unsubscribe {
  const path = `cases/${caseId}/escalation_logs`;
  const q = query(collection(db, 'cases', caseId, 'escalation_logs'), where('case_id', '==', caseId));
  return onSnapshot(
    q,
    (snapshot) => {
      const logs: CaseEscalationLog[] = snapshot.docs.map((d) => {
        const data = d.data();
        return {
          id: d.id,
          case_id: String(data.case_id ?? caseId),
          from_user_id: String(data.from_user_id ?? ''),
          from_user_name: String(data.from_user_name ?? ''),
          from_team_id: String(data.from_team_id ?? ''),
          from_team_name: String(data.from_team_name ?? ''),
          to_user_id: String(data.to_user_id ?? ''),
          to_user_name: String(data.to_user_name ?? ''),
          to_team_id: String(data.to_team_id ?? ''),
          to_team_name: String(data.to_team_name ?? ''),
          note: String(data.note ?? ''),
          status: (data.status as EscalationStatus) ?? 'pending',
          reject_reason: String(data.reject_reason ?? ''),
          sender_ack_done: Boolean(data.sender_ack_done),
          sender_ack_at: data.sender_ack_at ? timestampToIso(data.sender_ack_at) : '',
          created_at: timestampToIso(data.created_at),
          updated_at: timestampToIso(data.updated_at),
        };
      });
      logs.sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
      onData(logs);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch (wrapped) {
        onError(wrapped as Error);
      }
    }
  );
}

export async function createCaseEscalationDoc(
  currentUser: UserPublic,
  caseItem: CaseItem,
  targetUser: UserPublic,
  note: string
): Promise<void> {
  if (caseItem.pending_escalation_id) {
    throw new Error('เคสนี้กำลังรอการตอบรับ Escalate อยู่แล้ว');
  }
  if (targetUser.uid === currentUser.uid) {
    throw new Error('ไม่สามารถส่งต่อเคสให้ตัวเองได้');
  }

  const activeUid = auth.currentUser?.uid ?? currentUser.uid;
  const authUser = await fetchAuthoritativeUserProfile(activeUid, currentUser);
  const safeFromName =
    authUser.display_name.trim().slice(0, 120) ||
    authUser.username?.trim().slice(0, 120) ||
    'ผู้ใช้งาน';
  const safeFromTeamName = (authUser.team_name.trim() || authUser.team_id).slice(0, 80);

  const escRef = doc(collection(db, 'case_escalations'));
  const escLogRef = doc(db, 'cases', caseItem.id, 'escalation_logs', escRef.id);
  const caseRef = doc(db, 'cases', caseItem.id);
  const cleanNote = note.trim().slice(0, 500);
  const slaDue = (normalizeSlaDateTimeInput(caseItem.sla_due_at) || caseItem.sla_due_at).slice(0, 64);

  const resolvedCaseUrl = resolveCaseLinkDisplay(caseItem.case_no, caseItem.case_url).url;

  const batch = writeBatch(db);
  batch.set(escRef, {
    id: escRef.id,
    case_id: caseItem.id,
    case_no: caseItem.case_no.slice(0, MAX_CASE_LINK_LENGTH),
    ...(resolvedCaseUrl ? { case_url: resolvedCaseUrl.slice(0, MAX_CASE_LINK_LENGTH) } : {}),
    shop_id: caseItem.shop_id.slice(0, 64),
    issue_summary: caseItem.issue_summary.slice(0, 300),
    details_preview: caseItem.details.slice(0, 4000),
    sla_due_at: slaDue,
    from_user_id: authUser.uid,
    from_user_name: safeFromName,
    from_team_id: authUser.team_id,
    from_team_name: safeFromTeamName,
    to_user_id: targetUser.uid,
    to_user_name: targetUser.display_name.slice(0, 120),
    to_team_id: targetUser.team_id,
    to_team_name: targetUser.team_name.slice(0, 80),
    note: cleanNote,
    status: 'pending',
    reject_reason: '',
    sender_ack_done: false,
    created_at: serverTimestamp(),
    updated_at: serverTimestamp(),
  });

  batch.set(escLogRef, {
    id: escRef.id,
    case_id: caseItem.id,
    from_user_id: authUser.uid,
    from_user_name: safeFromName,
    from_team_id: authUser.team_id,
    from_team_name: safeFromTeamName,
    to_user_id: targetUser.uid,
    to_user_name: targetUser.display_name.slice(0, 120),
    to_team_id: targetUser.team_id,
    to_team_name: targetUser.team_name.slice(0, 80),
    note: cleanNote,
    status: 'pending',
    reject_reason: '',
    created_at: serverTimestamp(),
    updated_at: serverTimestamp(),
  });

  batch.update(caseRef, {
    pending_escalation_id: escRef.id,
    updated_at: serverTimestamp(),
  });

  queueCaseActivityLog(batch, caseItem.id, {
    actionType: 'escalation_sent',
    actor: { ...authUser, display_name: safeFromName, team_name: safeFromTeamName },
    title: `ส่งต่อเคส (Escalate) → ${targetUser.display_name}`,
    summary: cleanNote
      ? `${safeFromName} (${safeFromTeamName}) → ${targetUser.display_name} (${targetUser.team_name}) · หมายเหตุ: ${cleanNote}`
      : `${safeFromName} (${safeFromTeamName}) → ${targetUser.display_name} (${targetUser.team_name})`,
    changes: [
      {
        field: 'escalation_target',
        label: 'ส่งต่อถึง',
        old_value: `${safeFromName} (${safeFromTeamName})`,
        new_value: `${targetUser.display_name} (${targetUser.team_name})`,
      },
    ],
    sourceRefId: escRef.id,
  });

  await batch
    .commit()
    .catch((err) => handleFirestoreError(err, OperationType.WRITE, `case_escalations/${escRef.id}`));

  void dispatchTeamWebhook({
    eventType: 'escalation',
    teamIds: [targetUser.team_id],
    caseId: caseItem.id,
    caseNo: caseItem.case_no.slice(0, 200),
    caseUrl: resolvedCaseUrl ?? '',
    issueSummary: caseItem.issue_summary.slice(0, 300),
    slaDueAt: formatSlaWebhookText(slaDue).slice(0, 64),
    actorName: safeFromName,
    notePreview: cleanNote,
    extraInfo: `${safeFromName} (${safeFromTeamName}) ส่งต่อเคส ${caseItem.case_no} ถึง ${targetUser.display_name}`,
    dedupKey: `esc:${escRef.id}`,
  });
}

export async function acceptCaseEscalationDoc(esc: CaseEscalation): Promise<void> {
  const activeUid = auth.currentUser?.uid;
  if (!activeUid) {
    throw new Error('สิทธิ์เข้าสู่ระบบหมดอายุ กรุณาเข้าสู่ระบบใหม่อีกครั้ง');
  }
  const authUser = await fetchAuthoritativeUserProfile(activeUid);
  const batch = writeBatch(db);
  batch.update(doc(db, 'case_escalations', esc.id), {
    status: 'accepted',
    sender_ack_done: true,
    updated_at: serverTimestamp(),
  });
  batch.update(doc(db, 'cases', esc.case_id, 'escalation_logs', esc.id), {
    status: 'accepted',
    reject_reason: '',
    updated_at: serverTimestamp(),
  });
  batch.update(doc(db, 'cases', esc.case_id), {
    team_id: esc.to_team_id,
    team_name: esc.to_team_name.slice(0, 80),
    assignee_id: esc.to_user_id,
    assignee_name: esc.to_user_name.slice(0, 120),
    pending_escalation_id: '',
    updated_at: serverTimestamp(),
  });

  queueCaseActivityLog(batch, esc.case_id, {
    actionType: 'escalation_accepted',
    actor: authUser,
    title: 'ตอบรับเคส (Accepted)',
    summary: `รับเคสจาก ${esc.from_user_name} (${esc.from_team_name}) เข้าดูแลต่อเรียบร้อยแล้ว`,
    changes: [
      {
        field: 'assignee_name',
        label: 'ผู้รับผิดชอบ',
        old_value: `${esc.from_user_name} (${esc.from_team_name})`,
        new_value: `${esc.to_user_name} (${esc.to_team_name})`,
      },
    ],
    sourceRefId: esc.id,
  });

  await batch
    .commit()
    .catch((err) => handleFirestoreError(err, OperationType.UPDATE, `case_escalations/${esc.id}`));

  const resolvedCaseUrl = resolveCaseLinkDisplay(esc.case_no, esc.case_url).url ?? '';
  void dispatchTeamWebhook({
    eventType: 'escalation_outcome',
    teamIds: [esc.from_team_id],
    caseId: esc.case_id,
    caseNo: esc.case_no.slice(0, 200),
    caseUrl: resolvedCaseUrl,
    issueSummary: esc.issue_summary.slice(0, 300),
    slaDueAt: formatSlaWebhookText(esc.sla_due_at).slice(0, 64),
    actorName: esc.to_user_name.slice(0, 120),
    extraInfo: `${esc.to_user_name} (${esc.to_team_name}) ตอบรับเคส ${esc.case_no} จากทีม ${esc.from_team_name} เรียบร้อยแล้ว`,
    dedupKey: `esc_outcome:accepted:${esc.id}`,
  });
}

export async function rejectCaseEscalationDoc(
  esc: CaseEscalation,
  rejectReason: string
): Promise<void> {
  const activeUid = auth.currentUser?.uid;
  if (!activeUid) {
    throw new Error('สิทธิ์เข้าสู่ระบบหมดอายุ กรุณาเข้าสู่ระบบใหม่อีกครั้ง');
  }
  const authUser = await fetchAuthoritativeUserProfile(activeUid);
  const cleanReason = rejectReason.trim().slice(0, 500);
  const batch = writeBatch(db);
  batch.update(doc(db, 'case_escalations', esc.id), {
    status: 'rejected',
    reject_reason: cleanReason,
    sender_ack_done: false,
    updated_at: serverTimestamp(),
  });
  batch.update(doc(db, 'cases', esc.case_id, 'escalation_logs', esc.id), {
    status: 'rejected',
    reject_reason: cleanReason,
    updated_at: serverTimestamp(),
  });
  batch.update(doc(db, 'cases', esc.case_id), {
    pending_escalation_id: '',
    updated_at: serverTimestamp(),
  });

  queueCaseActivityLog(batch, esc.case_id, {
    actionType: 'escalation_rejected',
    actor: authUser,
    title: 'ปฏิเสธรับเคส (Reject) — ส่งกลับต้นทาง',
    summary: cleanReason
      ? `ส่งคืน ${esc.from_user_name} (${esc.from_team_name}) · เหตุผล: ${cleanReason}`
      : `ส่งคืนเคสให้ ${esc.from_user_name} (${esc.from_team_name}) ดูแลต่อ`,
    ...(cleanReason
      ? {
          changes: [
            {
              field: 'reject_reason',
              label: 'เหตุผลการส่งคืน',
              old_value: '',
              new_value: cleanReason,
            },
          ],
        }
      : {}),
    sourceRefId: esc.id,
  });

  await batch
    .commit()
    .catch((err) => handleFirestoreError(err, OperationType.UPDATE, `case_escalations/${esc.id}`));

  const resolvedCaseUrl = resolveCaseLinkDisplay(esc.case_no, esc.case_url).url ?? '';
  void dispatchTeamWebhook({
    eventType: 'escalation_outcome',
    teamIds: [esc.from_team_id],
    caseId: esc.case_id,
    caseNo: esc.case_no.slice(0, 200),
    caseUrl: resolvedCaseUrl,
    issueSummary: esc.issue_summary.slice(0, 300),
    slaDueAt: formatSlaWebhookText(esc.sla_due_at).slice(0, 64),
    actorName: esc.to_user_name.slice(0, 120),
    notePreview: cleanReason,
    extraInfo: `${esc.to_user_name} (${esc.to_team_name}) ปฏิเสธ/ส่งคืนเคส ${esc.case_no} กลับมายังทีม ${esc.from_team_name}`,
    dedupKey: `esc_outcome:rejected:${esc.id}`,
  });
}

export async function acknowledgeRejectedEscalationDoc(esc: CaseEscalation): Promise<void> {
  const activeUid = auth.currentUser?.uid;
  if (!activeUid) {
    throw new Error('สิทธิ์เข้าสู่ระบบหมดอายุ กรุณาเข้าสู่ระบบใหม่อีกครั้ง');
  }
  const authUser = await fetchAuthoritativeUserProfile(activeUid);
  const batch = writeBatch(db);
  batch.update(doc(db, 'case_escalations', esc.id), {
    sender_ack_done: true,
    updated_at: serverTimestamp(),
  });
  batch.update(doc(db, 'cases', esc.case_id, 'escalation_logs', esc.id), {
    sender_ack_done: true,
    sender_ack_at: serverTimestamp(),
  });

  queueCaseActivityLog(batch, esc.case_id, {
    actionType: 'escalation_reject_acked',
    actor: authUser,
    title: 'ต้นทางรับทราบการส่งคืน (Reject Acknowledged)',
    summary: `${esc.from_user_name} (${esc.from_team_name}) กดรับทราบการ Reject คืนเคสจาก ${esc.to_user_name} เรียบร้อยแล้ว`,
    sourceRefId: esc.id,
  });

  await batch
    .commit()
    .catch((err) => handleFirestoreError(err, OperationType.UPDATE, `case_escalations/${esc.id}`));
}

// ==================== ADMIN MUTATIONS ====================

export async function createStaffMemberDoc(
  currentUser: UserPublic,
  input: {
    username: string;
    password: string;
    display_name: string;
    position: Position;
    team: Team;
  }
): Promise<void> {
  const displayName = input.display_name.trim().slice(0, 120);
  if (!displayName) {
    throw new Error('กรุณาระบุชื่อ-นามสกุลผู้ใช้งาน');
  }
  if (input.username.includes('@')) {
    throw new Error('กรุณาระบุเฉพาะ Username (ไม่ต้องใส่ @ หรืออีเมล) เช่น somchai');
  }

  const { username, authEmail } = resolveLoginIdentifier(input.username);
  const password = input.password ?? '';
  if (password.length < 6) {
    throw new Error('รหัสผ่านต้องมีอย่างน้อย 6 ตัวอักษร');
  }

  const staffId = await sha256Hex(authEmail);
  const staffRef = doc(db, 'staff_directory', staffId);
  const existing = await getDoc(staffRef).catch((err) =>
    handleFirestoreError(err, OperationType.GET, `staff_directory/${staffId}`)
  );
  if (existing.exists()) {
    throw new Error(`ชื่อผู้ใช้ "${username}" มีอยู่ในระบบแล้ว`);
  }

  const secondaryApp =
    getApps().find((a) => a.name === 'AdminUserCreator') ??
    initializeApp(firebaseConfig, 'AdminUserCreator');
  const secondaryAuth = getAuth(secondaryApp);
  await setPersistence(secondaryAuth, inMemoryPersistence);

  let createdAuthUser: User | null = null;
  try {
    const cred = await createUserWithEmailAndPassword(secondaryAuth, authEmail, password);
    createdAuthUser = cred.user;
  } catch (err) {
    throw mapAuthErrorMessage(err, 'create', username);
  }

  const newUid = createdAuthUser.uid;
  try {
    const batch = writeBatch(db);
    batch.set(staffRef, {
      id: staffId,
      email: authEmail,
      username,
      display_name: displayName,
      position_id: input.position.id,
      position_name: input.position.name.slice(0, 80),
      role: input.position.role_level,
      team_id: input.team.id,
      team_name: input.team.name.slice(0, 80),
      is_active: true,
      linked_uid: newUid,
      created_at: serverTimestamp(),
      updated_at: serverTimestamp(),
    });
    batch.set(doc(db, 'users', newUid), {
      uid: newUid,
      staff_id: staffId,
      username,
      display_name: displayName,
      position_id: input.position.id,
      position_name: input.position.name.slice(0, 80),
      role: input.position.role_level,
      team_id: input.team.id,
      team_name: input.team.name.slice(0, 80),
      is_active: true,
      created_at: serverTimestamp(),
      updated_at: serverTimestamp(),
    });
    if (input.position.role_level === 'admin') {
      batch.set(doc(db, 'admins', newUid), {
        uid: newUid,
        granted_by: currentUser.uid,
        granted_at: serverTimestamp(),
      });
    }
    await batch.commit();
  } catch (err) {
    await createdAuthUser.delete().catch(() => {});
    handleFirestoreError(err, OperationType.CREATE, `staff_directory/${staffId}`);
  } finally {
    await signOut(secondaryAuth).catch(() => {});
  }
}

export async function updateStaffMemberDoc(
  currentUser: UserPublic,
  staff: StaffEntry,
  input: {
    display_name: string;
    position: Position;
    team: Team;
    is_active: boolean;
  },
  allStaff: StaffEntry[]
): Promise<void> {
  const displayName = input.display_name.trim().slice(0, 120);
  if (!displayName) {
    throw new Error('กรุณาระบุชื่อ-นามสกุลผู้ใช้งาน');
  }

  if (staff.role === 'admin' && (input.position.role_level !== 'admin' || !input.is_active)) {
    const otherActiveAdmins = allStaff.filter(
      (s) => s.id !== staff.id && s.role === 'admin' && s.is_active
    );
    if (otherActiveAdmins.length === 0) {
      throw new Error('ไม่สามารถลดสิทธิ์หรือปิดการใช้งาน Admin คนสุดท้ายได้');
    }
  }

  const batch = writeBatch(db);
  batch.update(doc(db, 'staff_directory', staff.id), {
    display_name: displayName,
    position_id: input.position.id,
    position_name: input.position.name.slice(0, 80),
    role: input.position.role_level,
    team_id: input.team.id,
    team_name: input.team.name.slice(0, 80),
    is_active: input.is_active,
    updated_at: serverTimestamp(),
  });

  if (staff.linked_uid) {
    batch.update(doc(db, 'users', staff.linked_uid), {
      display_name: displayName,
      position_id: input.position.id,
      position_name: input.position.name.slice(0, 80),
      role: input.position.role_level,
      team_id: input.team.id,
      team_name: input.team.name.slice(0, 80),
      is_active: input.is_active,
      updated_at: serverTimestamp(),
    });

    const adminRef = doc(db, 'admins', staff.linked_uid);
    const existingAdminSnap = await getDoc(adminRef).catch((err) =>
      handleFirestoreError(err, OperationType.GET, `admins/${staff.linked_uid}`)
    );

    if (input.position.role_level === 'admin' && input.is_active) {
      if (!existingAdminSnap.exists()) {
        batch.set(adminRef, {
          uid: staff.linked_uid,
          granted_by: currentUser.uid,
          granted_at: serverTimestamp(),
        });
      }
    } else if (staff.linked_uid !== currentUser.uid && existingAdminSnap.exists()) {
      batch.delete(adminRef);
    }
  }

  await batch
    .commit()
    .catch((err) => handleFirestoreError(err, OperationType.UPDATE, `staff_directory/${staff.id}`));
}

export async function deleteStaffMemberDoc(currentUser: UserPublic, staff: StaffEntry): Promise<void> {
  if (staff.linked_uid && staff.linked_uid === currentUser.uid) {
    throw new Error('ไม่สามารถลบบัญชีของตัวเองที่กำลังใช้งานอยู่ได้');
  }
  const batch = writeBatch(db);
  batch.delete(doc(db, 'staff_directory', staff.id));
  if (staff.linked_uid) {
    batch.delete(doc(db, 'users', staff.linked_uid));
    batch.delete(doc(db, 'admins', staff.linked_uid));
  }
  await batch
    .commit()
    .catch((err) => handleFirestoreError(err, OperationType.DELETE, `staff_directory/${staff.id}`));
}

export async function createTeamDoc(
  input: { name: string; description: string },
  existingTeams: Team[]
): Promise<void> {
  const name = input.name.trim().slice(0, 80);
  const description = input.description.trim().slice(0, 300);
  if (!name) {
    throw new Error('กรุณาระบุชื่อทีม / แผนก');
  }
  if (existingTeams.some((t) => t.name.toLowerCase() === name.toLowerCase())) {
    throw new Error(`ทีม "${name}" มีอยู่ในระบบแล้ว`);
  }

  const newRef = doc(collection(db, 'teams'));
  await setDoc(newRef, {
    id: newRef.id,
    name,
    description,
    is_archived: false,
    created_at: serverTimestamp(),
    updated_at: serverTimestamp(),
  }).catch((err) => handleFirestoreError(err, OperationType.CREATE, `teams/${newRef.id}`));
}

export async function deleteTeamDoc(
  team: Team,
  staffList: StaffEntry[],
  cases: CaseItem[]
): Promise<void> {
  const userCnt = staffList.filter((s) => s.team_id === team.id).length;
  const caseCnt = cases.filter((c) => c.team_id === team.id).length;
  if (userCnt > 0 || caseCnt > 0) {
    throw new Error(`ไม่สามารถลบทีมได้ เนื่องจากยังมีสมาชิก (${userCnt}) หรือเคส (${caseCnt}) สังกัดอยู่`);
  }
  await deleteDoc(doc(db, 'teams', team.id)).catch((err) =>
    handleFirestoreError(err, OperationType.DELETE, `teams/${team.id}`)
  );
}

export async function createPositionDoc(
  input: { name: string; role_level: RoleLevel },
  existingPositions: Position[]
): Promise<void> {
  const name = input.name.trim().slice(0, 80);
  if (!name) {
    throw new Error('กรุณาระบุชื่อตำแหน่ง');
  }
  if (existingPositions.some((p) => p.name.toLowerCase() === name.toLowerCase())) {
    throw new Error(`ตำแหน่ง "${name}" มีอยู่ในระบบแล้ว`);
  }

  const newRef = doc(collection(db, 'positions'));
  await setDoc(newRef, {
    id: newRef.id,
    name,
    role_level: input.role_level,
    is_system: false,
    is_archived: false,
    created_at: serverTimestamp(),
    updated_at: serverTimestamp(),
  }).catch((err) => handleFirestoreError(err, OperationType.CREATE, `positions/${newRef.id}`));
}

export async function deletePositionDoc(pos: Position, staffList: StaffEntry[]): Promise<void> {
  if (pos.is_system) {
    throw new Error(`ไม่สามารถลบตำแหน่งหลัก "${pos.name}" ของระบบได้`);
  }
  const userCnt = staffList.filter((s) => s.position_id === pos.id).length;
  if (userCnt > 0) {
    throw new Error(`ไม่สามารถลบตำแหน่ง "${pos.name}" ได้ เนื่องจากมีผู้ใช้งานอยู่ ${userCnt} คน`);
  }
  await deleteDoc(doc(db, 'positions', pos.id)).catch((err) =>
    handleFirestoreError(err, OperationType.DELETE, `positions/${pos.id}`)
  );
}

// ==================== CS FAQ KNOWLEDGE BASE ====================

async function requireTlOrAdminUser(
  currentUser: UserPublic,
  permissionDeniedMessage = 'เฉพาะหัวหน้าทีม (TL) ขึ้นไปเท่านั้นที่สามารถเพิ่ม แก้ไข หรือลบ FAQ และหมวดหมู่ได้'
): Promise<{ activeUid: string; authUser: UserPublic; actorName: string }> {
  const activeUid = auth.currentUser?.uid;
  if (!activeUid) {
    throw new Error('สิทธิ์เข้าสู่ระบบหมดอายุ กรุณาเข้าสู่ระบบใหม่อีกครั้ง');
  }
  const authUser = await fetchAuthoritativeUserProfile(activeUid, currentUser);
  if (authUser.role !== 'admin' && authUser.role !== 'tl') {
    throw new Error(permissionDeniedMessage);
  }
  const actorName = (authUser.display_name || authUser.username || 'Staff')
    .trim()
    .slice(0, 120);
  return { activeUid, authUser, actorName };
}

function mapFaqCategorySnapshotDoc(id: string, data: Record<string, unknown>): FaqCategoryItem {
  return {
    id,
    name: String(data.name ?? '').trim(),
    is_archived: Boolean(data.is_archived),
    created_by: String(data.created_by ?? ''),
    created_by_name: String(data.created_by_name ?? ''),
    created_at: timestampToIso(data.created_at),
    updated_at: timestampToIso(data.updated_at),
  };
}

export function subscribeFaqCategories(
  onData: (items: FaqCategoryItem[]) => void,
  onError: (err: Error) => void
): Unsubscribe {
  const path = 'faq_categories';
  const q = query(collection(db, path), where('is_archived', '==', false));
  return onSnapshot(
    q,
    (snapshot) => {
      const list = snapshot.docs
        .map((d) => mapFaqCategorySnapshotDoc(d.id, d.data()))
        .filter((item) => item.name.length > 0 && !item.is_archived);
      list.sort((a, b) => a.name.localeCompare(b.name, 'th'));
      onData(list);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch (wrapped) {
        onError(wrapped as Error);
      }
    }
  );
}

export async function createFaqCategoryDoc(
  currentUser: UserPublic,
  rawName: string,
  existingCategories: FaqCategoryItem[]
): Promise<string> {
  const { activeUid, actorName } = await requireTlOrAdminUser(currentUser);
  const name = rawName.trim().slice(0, 80);
  if (!name) {
    throw new Error('กรุณาระบุชื่อหมวดหมู่ FAQ');
  }
  if (existingCategories.some((c) => c.name.trim().toLowerCase() === name.toLowerCase())) {
    throw new Error(`หมวดหมู่ "${name}" มีอยู่ในระบบแล้ว`);
  }

  const newRef = doc(collection(db, 'faq_categories'));
  await setDoc(newRef, {
    id: newRef.id,
    name,
    is_archived: false,
    created_by: activeUid,
    created_by_name: actorName,
    created_at: serverTimestamp(),
    updated_at: serverTimestamp(),
  }).catch((err) => handleFirestoreError(err, OperationType.CREATE, `faq_categories/${newRef.id}`));

  return newRef.id;
}

export async function createFaqCategoriesBatchDoc(
  currentUser: UserPublic,
  rawNames: string[],
  existingCategories: FaqCategoryItem[]
): Promise<{ createdCount: number; skippedDuplicates: string[] }> {
  const { activeUid, actorName } = await requireTlOrAdminUser(currentUser);
  const existingSet = new Set(
    existingCategories.map((c) => c.name.trim().toLowerCase()).filter(Boolean)
  );
  const seenNew = new Set<string>();
  const toCreate: string[] = [];
  const skippedDuplicates: string[] = [];

  for (const raw of rawNames) {
    const clean = raw.trim().slice(0, 80);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (existingSet.has(key) || seenNew.has(key)) {
      skippedDuplicates.push(clean);
      continue;
    }
    seenNew.add(key);
    toCreate.push(clean);
  }

  if (toCreate.length === 0) {
    if (skippedDuplicates.length > 0) {
      throw new Error(`หมวดหมู่ทั้งหมดที่มีการระบุ (${skippedDuplicates.join(', ')}) มีอยู่ในระบบแล้ว`);
    }
    throw new Error('กรุณาระบุชื่อหมวดหมู่ FAQ อย่างน้อย 1 รายการ');
  }

  for (let i = 0; i < toCreate.length; i += 400) {
    const batch = writeBatch(db);
    for (const name of toCreate.slice(i, i + 400)) {
      const newRef = doc(collection(db, 'faq_categories'));
      batch.set(newRef, {
        id: newRef.id,
        name,
        is_archived: false,
        created_by: activeUid,
        created_by_name: actorName,
        created_at: serverTimestamp(),
        updated_at: serverTimestamp(),
      });
    }
    await batch
      .commit()
      .catch((err) => handleFirestoreError(err, OperationType.WRITE, 'faq_categories'));
  }

  return { createdCount: toCreate.length, skippedDuplicates };
}

export async function deleteFaqCategoryDoc(
  currentUser: UserPublic,
  categoryId: string
): Promise<void> {
  await requireTlOrAdminUser(currentUser);
  const cleanId = categoryId.trim();
  if (!cleanId || !VALID_ID_RE.test(cleanId)) {
    throw new Error('รหัสหมวดหมู่ไม่ถูกต้อง');
  }
  await deleteDoc(doc(db, 'faq_categories', cleanId)).catch((err) =>
    handleFirestoreError(err, OperationType.DELETE, `faq_categories/${cleanId}`)
  );
}

export async function deleteAllFaqCategoriesDoc(
  currentUser: UserPublic,
  fallbackCategories: FaqCategoryItem[] = []
): Promise<number> {
  await requireTlOrAdminUser(currentUser);
  const snap = await getDocs(
    query(collection(db, 'faq_categories'), where('is_archived', '==', false))
  ).catch(() => null);
  const refs = snap
    ? snap.docs.map((d) => d.ref)
    : fallbackCategories.map((c) => doc(db, 'faq_categories', c.id));

  if (refs.length === 0) return 0;

  for (let i = 0; i < refs.length; i += 400) {
    const batch = writeBatch(db);
    for (const ref of refs.slice(i, i + 400)) {
      batch.delete(ref);
    }
    await batch
      .commit()
      .catch((err) => handleFirestoreError(err, OperationType.DELETE, 'faq_categories'));
  }

  return refs.length;
}

function sanitizeFaqTagsForWrite(rawTags: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tag of rawTags) {
    const clean = String(tag ?? '').trim().slice(0, 60);
    if (!clean || seen.has(clean.toLowerCase())) continue;
    seen.add(clean.toLowerCase());
    out.push(clean);
    if (out.length >= 12) break;
  }
  return out;
}

function mapFaqSnapshotDoc(id: string, data: Record<string, unknown>): FaqItem {
  const rawTags = Array.isArray(data.tags)
    ? data.tags
        .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
        .map((t) => t.trim().slice(0, 60))
        .slice(0, 12)
    : [];
  return {
    id,
    title: String(data.title ?? ''),
    category: String(data.category ?? 'ทั่วไป'),
    tags: rawTags,
    master_answer: String(data.master_answer ?? ''),
    key_facts: String(data.key_facts ?? ''),
    internal_note: String(data.internal_note ?? ''),
    is_pinned: Boolean(data.is_pinned),
    is_archived: Boolean(data.is_archived),
    created_by: String(data.created_by ?? ''),
    created_by_name: String(data.created_by_name ?? ''),
    updated_by: String(data.updated_by ?? ''),
    updated_by_name: String(data.updated_by_name ?? ''),
    created_at: timestampToIso(data.created_at),
    updated_at: timestampToIso(data.updated_at),
  };
}

export function subscribeFaqs(
  currentUser: UserPublic,
  onData: (items: FaqItem[]) => void,
  onError: (err: Error) => void
): Unsubscribe {
  const path = 'faqs';
  const targetQuery =
    currentUser.role === 'admin' || currentUser.role === 'tl'
      ? collection(db, path)
      : query(collection(db, path), where('is_archived', '==', false));

  return onSnapshot(
    targetQuery,
    (snapshot) => {
      const list = snapshot.docs.map((d) => mapFaqSnapshotDoc(d.id, d.data()));
      list.sort((a, b) => {
        if (a.is_pinned !== b.is_pinned) return a.is_pinned ? -1 : 1;
        return new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime();
      });
      onData(list);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch (wrapped) {
        onError(wrapped as Error);
      }
    }
  );
}

export interface UpsertFaqInput {
  title: string;
  category: string;
  tags: string[];
  master_answer: string;
  key_facts: string;
  internal_note: string;
  is_pinned: boolean;
  is_archived?: boolean;
}

export async function createFaqDoc(currentUser: UserPublic, input: UpsertFaqInput): Promise<string> {
  const { activeUid, actorName } = await requireTlOrAdminUser(currentUser);
  const title = input.title.trim().slice(0, 200);
  const category = input.category.trim().slice(0, 80);
  const masterAnswer = input.master_answer.trim().slice(0, 4000);
  const keyFacts = input.key_facts.trim().slice(0, 1000);
  const internalNote = input.internal_note.trim().slice(0, 1500);
  const tags = sanitizeFaqTagsForWrite(input.tags);

  if (!title) throw new Error('กรุณาระบุหัวข้อหรือคำถามหลักของ FAQ');
  if (!category) throw new Error('กรุณาเลือกหมวดหมู่ของ FAQ (หรือเพิ่มหมวดหมู่ก่อน)');
  if (!masterAnswer) throw new Error('กรุณาระบุคำตอบมาตรฐานสำหรับส่งลูกค้า');

  const newRef = doc(collection(db, 'faqs'));
  await setDoc(newRef, {
    id: newRef.id,
    title,
    category,
    tags,
    master_answer: masterAnswer,
    key_facts: keyFacts,
    internal_note: internalNote,
    is_pinned: Boolean(input.is_pinned),
    is_archived: false,
    created_by: activeUid,
    created_by_name: actorName,
    updated_by: activeUid,
    updated_by_name: actorName,
    created_at: serverTimestamp(),
    updated_at: serverTimestamp(),
  }).catch((err) => handleFirestoreError(err, OperationType.CREATE, `faqs/${newRef.id}`));

  return newRef.id;
}

export async function updateFaqDoc(
  currentUser: UserPublic,
  faq: FaqItem,
  input: UpsertFaqInput
): Promise<void> {
  const { activeUid, actorName } = await requireTlOrAdminUser(currentUser);
  const title = input.title.trim().slice(0, 200);
  const category = input.category.trim().slice(0, 80);
  const masterAnswer = input.master_answer.trim().slice(0, 4000);
  const keyFacts = input.key_facts.trim().slice(0, 1000);
  const internalNote = input.internal_note.trim().slice(0, 1500);
  const tags = sanitizeFaqTagsForWrite(input.tags);

  if (!title) throw new Error('กรุณาระบุหัวข้อหรือคำถามหลักของ FAQ');
  if (!category) throw new Error('กรุณาเลือกหมวดหมู่ของ FAQ');
  if (!masterAnswer) throw new Error('กรุณาระบุคำตอบมาตรฐานสำหรับส่งลูกค้า');

  await updateDoc(doc(db, 'faqs', faq.id), {
    title,
    category,
    tags,
    master_answer: masterAnswer,
    key_facts: keyFacts,
    internal_note: internalNote,
    is_pinned: Boolean(input.is_pinned),
    is_archived: input.is_archived ?? faq.is_archived,
    updated_by: activeUid,
    updated_by_name: actorName,
    updated_at: serverTimestamp(),
  }).catch((err) => handleFirestoreError(err, OperationType.UPDATE, `faqs/${faq.id}`));
}

export async function toggleFaqPinDoc(currentUser: UserPublic, faq: FaqItem): Promise<void> {
  const { activeUid, actorName } = await requireTlOrAdminUser(currentUser);
  await updateDoc(doc(db, 'faqs', faq.id), {
    is_pinned: !faq.is_pinned,
    updated_by: activeUid,
    updated_by_name: actorName,
    updated_at: serverTimestamp(),
  }).catch((err) => handleFirestoreError(err, OperationType.UPDATE, `faqs/${faq.id}`));
}

export async function deleteFaqDoc(currentUser: UserPublic, faqId: string): Promise<void> {
  await requireTlOrAdminUser(currentUser);
  await deleteDoc(doc(db, 'faqs', faqId)).catch((err) =>
    handleFirestoreError(err, OperationType.DELETE, `faqs/${faqId}`)
  );
}

export async function seedSampleFaqsDoc(
  currentUser: UserPublic,
  samples: Array<{
    title: string;
    category: string;
    tags: string[];
    master_answer: string;
    key_facts: string;
    internal_note: string;
    is_pinned: boolean;
  }>,
  existingCategories: FaqCategoryItem[] = []
): Promise<number> {
  const { activeUid, actorName } = await requireTlOrAdminUser(currentUser);
  const existingCatNames = new Set(
    existingCategories.map((c) => c.name.trim().toLowerCase()).filter(Boolean)
  );
  const batch = writeBatch(db);
  let count = 0;

  for (const item of samples.slice(0, 10)) {
    const cleanCat = item.category.trim().slice(0, 80);
    if (cleanCat && !existingCatNames.has(cleanCat.toLowerCase())) {
      existingCatNames.add(cleanCat.toLowerCase());
      const catRef = doc(collection(db, 'faq_categories'));
      batch.set(catRef, {
        id: catRef.id,
        name: cleanCat,
        is_archived: false,
        created_by: activeUid,
        created_by_name: actorName,
        created_at: serverTimestamp(),
        updated_at: serverTimestamp(),
      });
    }

    const newRef = doc(collection(db, 'faqs'));
    batch.set(newRef, {
      id: newRef.id,
      title: item.title.trim().slice(0, 200),
      category: cleanCat,
      tags: sanitizeFaqTagsForWrite(item.tags),
      master_answer: item.master_answer.trim().slice(0, 4000),
      key_facts: item.key_facts.trim().slice(0, 1000),
      internal_note: item.internal_note.trim().slice(0, 1500),
      is_pinned: Boolean(item.is_pinned),
      is_archived: false,
      created_by: activeUid,
      created_by_name: actorName,
      updated_by: activeUid,
      updated_by_name: actorName,
      created_at: serverTimestamp(),
      updated_at: serverTimestamp(),
    });
    count += 1;
  }

  await batch
    .commit()
    .catch((err) => handleFirestoreError(err, OperationType.WRITE, 'faqs'));
  return count;
}

// ==================== TEAM INCIDENT / ANNOUNCEMENT BANNERS ====================

const ANNOUNCEMENT_MANAGER_DENIED_MSG =
  'เฉพาะหัวหน้าทีม (TL) หรือ Admin เท่านั้นที่สามารถจัดการแถบประกาศสำคัญของทีมได้';

function normalizeAnnouncementSeverity(raw: unknown): AnnouncementSeverity {
  if (raw === 'critical' || raw === 'warning' || raw === 'info') {
    return raw;
  }
  return 'info';
}

function mapTeamAnnouncementSnapshotDoc(
  id: string,
  data: Record<string, unknown>
): TeamAnnouncement {
  return {
    id,
    title: String(data.title ?? '').trim(),
    message: String(data.message ?? '').trim(),
    severity: normalizeAnnouncementSeverity(data.severity),
    scope_team_id: String(data.scope_team_id ?? 'all').trim() || 'all',
    scope_team_name: String(data.scope_team_name ?? 'ทุกทีม').trim() || 'ทุกทีม',
    reference_case_no: String(data.reference_case_no ?? '').trim(),
    action_guide: String(data.action_guide ?? '').trim(),
    is_active: Boolean(data.is_active),
    expires_at: String(data.expires_at ?? '').trim(),
    created_by: String(data.created_by ?? ''),
    created_by_name: String(data.created_by_name ?? ''),
    updated_by: String(data.updated_by ?? ''),
    updated_by_name: String(data.updated_by_name ?? ''),
    created_at: timestampToIso(data.created_at),
    updated_at: timestampToIso(data.updated_at),
  };
}

export function subscribeTeamAnnouncements(
  currentUser: UserPublic,
  onData: (items: TeamAnnouncement[]) => void,
  onError: (err: Error) => void
): Unsubscribe {
  const path = 'team_announcements';
  const isManager = currentUser.role === 'admin' || currentUser.role === 'tl';

  if (isManager) {
    const q = query(collection(db, path), limit(50));
    return onSnapshot(
      q,
      (snapshot) => {
        const list = snapshot.docs
          .map((d) => mapTeamAnnouncementSnapshotDoc(d.id, d.data()))
          .filter((item) => item.title.length > 0 && item.message.length > 0);
        onData(list);
      },
      (error) => {
        try {
          handleFirestoreError(error, OperationType.LIST, path);
        } catch (wrapped) {
          onError(wrapped as Error);
        }
      }
    );
  }

  // Agents query strictly active global + own-team announcements via two static-rule-safe listeners
  const globalMap = new Map<string, TeamAnnouncement>();
  const teamMap = new Map<string, TeamAnnouncement>();

  const emitMerged = () => {
    const merged = new Map<string, TeamAnnouncement>([...globalMap, ...teamMap]);
    onData(Array.from(merged.values()));
  };

  const handleListErr = (error: unknown) => {
    try {
      handleFirestoreError(error, OperationType.LIST, path);
    } catch (wrapped) {
      onError(wrapped as Error);
    }
  };

  const unsubGlobal = onSnapshot(
    query(
      collection(db, path),
      where('is_active', '==', true),
      where('scope_team_id', '==', 'all'),
      limit(30)
    ),
    (snapshot) => {
      globalMap.clear();
      for (const d of snapshot.docs) {
        const mapped = mapTeamAnnouncementSnapshotDoc(d.id, d.data());
        if (mapped.title && mapped.message) {
          globalMap.set(d.id, mapped);
        }
      }
      emitMerged();
    },
    handleListErr
  );

  const unsubTeam = onSnapshot(
    query(
      collection(db, path),
      where('is_active', '==', true),
      where('scope_team_id', '==', currentUser.team_id),
      limit(30)
    ),
    (snapshot) => {
      teamMap.clear();
      for (const d of snapshot.docs) {
        const mapped = mapTeamAnnouncementSnapshotDoc(d.id, d.data());
        if (mapped.title && mapped.message) {
          teamMap.set(d.id, mapped);
        }
      }
      emitMerged();
    },
    handleListErr
  );

  return () => {
    unsubGlobal();
    unsubTeam();
  };
}

export interface UpsertTeamAnnouncementInput {
  title: string;
  message: string;
  severity: AnnouncementSeverity;
  scope_team_id: string;
  reference_case_no?: string;
  action_guide?: string;
  is_active: boolean;
  expires_at?: string;
}

function validateAndSanitizeAnnouncementInput(
  input: UpsertTeamAnnouncementInput,
  teams: Team[]
) {
  const title = input.title.trim().slice(0, 120);
  const message = input.message.trim().slice(0, 600);
  const severity = normalizeAnnouncementSeverity(input.severity);
  const rawScopeTeamId = (input.scope_team_id || 'all').trim();
  const referenceCaseNo = (input.reference_case_no ?? '').trim().slice(0, 120);
  const actionGuide = (input.action_guide ?? '').trim().slice(0, 300);
  const expiresAt = (input.expires_at ?? '').trim().slice(0, 64);

  if (!title) {
    throw new Error('กรุณาระบุหัวข้อประกาศสำคัญ');
  }
  if (!message) {
    throw new Error('กรุณาระบุรายละเอียดประกาศและแนวทางปฏิบัติสำหรับทีม');
  }

  let scopeTeamId = 'all';
  let scopeTeamName = 'ทุกทีม';
  if (rawScopeTeamId !== 'all') {
    if (!VALID_ID_RE.test(rawScopeTeamId)) {
      throw new Error('รหัสทีมที่เลือกไม่ถูกต้อง');
    }
    const matchedTeam = teams.find((t) => t.id === rawScopeTeamId);
    if (!matchedTeam) {
      throw new Error('ไม่พบทีมที่เลือกในระบบ');
    }
    scopeTeamId = matchedTeam.id;
    scopeTeamName = matchedTeam.name.trim().slice(0, 80) || matchedTeam.id;
  }

  return {
    title,
    message,
    severity,
    scope_team_id: scopeTeamId,
    scope_team_name: scopeTeamName,
    reference_case_no: referenceCaseNo,
    action_guide: actionGuide,
    is_active: Boolean(input.is_active),
    expires_at: expiresAt,
  };
}

export async function createTeamAnnouncementDoc(
  currentUser: UserPublic,
  input: UpsertTeamAnnouncementInput,
  teams: Team[]
): Promise<string> {
  const { activeUid, actorName } = await requireTlOrAdminUser(
    currentUser,
    ANNOUNCEMENT_MANAGER_DENIED_MSG
  );
  const clean = validateAndSanitizeAnnouncementInput(input, teams);

  const newRef = doc(collection(db, 'team_announcements'));
  await setDoc(newRef, {
    id: newRef.id,
    ...clean,
    created_by: activeUid,
    created_by_name: actorName,
    updated_by: activeUid,
    updated_by_name: actorName,
    created_at: serverTimestamp(),
    updated_at: serverTimestamp(),
  }).catch((err) =>
    handleFirestoreError(err, OperationType.CREATE, `team_announcements/${newRef.id}`)
  );

  return newRef.id;
}

export async function updateTeamAnnouncementDoc(
  currentUser: UserPublic,
  announcement: TeamAnnouncement,
  input: UpsertTeamAnnouncementInput,
  teams: Team[]
): Promise<void> {
  const { activeUid, actorName } = await requireTlOrAdminUser(
    currentUser,
    ANNOUNCEMENT_MANAGER_DENIED_MSG
  );
  const clean = validateAndSanitizeAnnouncementInput(input, teams);

  await updateDoc(doc(db, 'team_announcements', announcement.id), {
    ...clean,
    updated_by: activeUid,
    updated_by_name: actorName,
    updated_at: serverTimestamp(),
  }).catch((err) =>
    handleFirestoreError(err, OperationType.UPDATE, `team_announcements/${announcement.id}`)
  );
}

export async function toggleTeamAnnouncementActiveDoc(
  currentUser: UserPublic,
  announcement: TeamAnnouncement
): Promise<void> {
  const { activeUid, actorName } = await requireTlOrAdminUser(
    currentUser,
    ANNOUNCEMENT_MANAGER_DENIED_MSG
  );

  await updateDoc(doc(db, 'team_announcements', announcement.id), {
    is_active: !announcement.is_active,
    updated_by: activeUid,
    updated_by_name: actorName,
    updated_at: serverTimestamp(),
  }).catch((err) =>
    handleFirestoreError(err, OperationType.UPDATE, `team_announcements/${announcement.id}`)
  );
}

export async function deleteTeamAnnouncementDoc(
  currentUser: UserPublic,
  announcementId: string
): Promise<void> {
  await requireTlOrAdminUser(currentUser, ANNOUNCEMENT_MANAGER_DENIED_MSG);
  const cleanId = announcementId.trim();
  if (!cleanId || !VALID_ID_RE.test(cleanId)) {
    throw new Error('รหัสประกาศไม่ถูกต้อง');
  }
  await deleteDoc(doc(db, 'team_announcements', cleanId)).catch((err) =>
    handleFirestoreError(err, OperationType.DELETE, `team_announcements/${cleanId}`)
  );
}


