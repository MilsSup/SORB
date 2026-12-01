import { hash } from 'bcryptjs';
import { deflateSync } from 'node:zlib';
import { config } from '../src/config.js';
import type {
  EquipmentMobility, MembershipRole, ResourceCategory, ResourceExceptionKind, SpecialistServiceMode,
} from '../src/generated/prisma/enums.js';
import { deleteMediaFiles, writeMediaFile } from '../src/lib/media-storage.js';
import { prisma } from '../src/lib/prisma.js';
import type { Tx } from '../src/lib/org-access.js';

const DEMO_PASSWORD = 'Rezervika-dev-2026!';

const DEMO_USERS = [
  { id: 'e498ddc0-9ed8-4786-a874-890ef3011b58', email: 'demo@rezervika.example', name: 'Елена Волкова' },
  { id: 'b1000000-0000-4000-8000-000000000002', email: 'admin@rezervika.example', name: 'Артём Соколов' },
  { id: 'b1000000-0000-4000-8000-000000000003', email: 'responsible@rezervika.example', name: 'Мария Орлова' },
  { id: 'b1000000-0000-4000-8000-000000000004', email: 'staff@rezervika.example', name: 'Дмитрий Морозов' },
  { id: 'b1000000-0000-4000-8000-000000000005', email: 'lecturer@rezervika.example', name: 'Ольга Лебедева' },
  { id: 'b1000000-0000-4000-8000-000000000006', email: 'applicant@rezervika.example', name: 'Ирина Новикова' },
] as const;

const ORG_IDS = {
  media: 'a1000000-0000-4000-8000-000000000001',
  edu: 'a1000000-0000-4000-8000-000000000002',
  lab: 'a1000000-0000-4000-8000-000000000003',
} as const;

const BOOKING_REQUEST_IDS = {
  mediaTodayCourse: 'c1000000-0000-4000-8000-000000000001',
  mediaPendingPodcast: 'c1000000-0000-4000-8000-000000000002',
  mediaRevisionCatalog: 'c1000000-0000-4000-8000-000000000003',
  mediaConfirmedTarget: 'c1000000-0000-4000-8000-000000000004',
  mediaConfirmedEdit: 'c1000000-0000-4000-8000-000000000005',
  eduPendingLecture: 'c1000000-0000-4000-8000-000000000006',
  labPendingTest: 'c1000000-0000-4000-8000-000000000007',
} as const;

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.byteLength, 0);
  const typeBytes = Buffer.from(type, 'ascii');
  const payload = Buffer.concat([typeBytes, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(payload), 0);
  return Buffer.concat([len, payload, crc]);
}

function makeSamplePng(rgbTop: [number, number, number], rgbBottom: [number, number, number]): Uint8Array {
  const width = 96;
  const height = 64;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const t = y / (height - 1);
    const rowStart = y * (width * 3 + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < width; x++) {
      const s = x / (width - 1);
      const px = rowStart + 1 + x * 3;
      raw[px] = Math.round(rgbTop[0] * (1 - t) + rgbBottom[0] * t * (0.7 + 0.3 * s));
      raw[px + 1] = Math.round(rgbTop[1] * (1 - t) + rgbBottom[1] * t);
      raw[px + 2] = Math.round(rgbTop[2] * (1 - s) + rgbBottom[2] * s);
    }
  }
  const compressed = deflateSync(raw);
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const bytes = Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', compressed), pngChunk('IEND', Buffer.alloc(0))]);
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function zoneClock(instant: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(instant);
  return Object.fromEntries(parts.map(p => [p.type, p.value]));
}

function addDays(day: string, delta: number): string {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function weekday(day: string): number {
  return (new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7;
}

function nextWorkday(afterDay: string, minOffsetDays = 1): string {
  let day = addDays(afterDay, minOffsetDays);
  while (weekday(day) >= 5) day = addDays(day, 1);
  return day;
}

function zonedInstant(day: string, time: string, timeZone: string): Date {
  const target = Date.parse(`${day}T${time}:00Z`);
  for (const delta of [-86_400_000, 0, 86_400_000]) {
    const sample = new Date(target + delta);
    const p = zoneClock(sample, timeZone);
    const offset = Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:00Z`) - sample.getTime();
    const candidate = new Date(target - offset);
    const check = zoneClock(candidate, timeZone);
    if (`${check.year}-${check.month}-${check.day}` === day && `${check.hour}:${check.minute}` === time) {
      return candidate;
    }
  }
  return new Date(target);
}

type EnsuredUser = { id: string; legacyId: number; email: string; name: string };

async function ensureUser(tx: Tx, input: (typeof DEMO_USERS)[number], passwordHash: string): Promise<EnsuredUser> {
  const existing = await tx.user.findFirst({
    where: { OR: [{ id: input.id }, { email: { equals: input.email, mode: 'insensitive' } }] },
    select: { id: true, legacyId: true, email: true, name: true },
  });
  if (existing) return existing;
  return tx.user.create({
    data: { id: input.id, email: input.email, name: input.name, passwordHash, emailVerifiedAt: new Date() },
    select: { id: true, legacyId: true, email: true, name: true },
  });
}

async function ensureOrganization(
  tx: Tx,
  input: {
    id: string;
    name: string;
    inn: string | null;
    city: string;
    timezone: string;
    description: string;
    discoverable: boolean;
    hasCustomSchedule: boolean;
    owner: EnsuredUser;
    schedule?: { dayOfWeek: number; startMinute: number; endMinute: number }[];
  },
) {
  let org = await tx.organization.findFirst({
    where: { OR: [{ id: input.id }, { name: input.name }] },
    select: { id: true, legacyId: true, name: true, timezone: true },
  });
  if (!org) {
    org = await tx.organization.create({
      data: {
        id: input.id,
        name: input.name,
        inn: input.inn,
        city: input.city,
        timezone: input.timezone,
        description: input.description,
        discoverable: input.discoverable,
        hasCustomSchedule: input.hasCustomSchedule,
        memberships: { create: { userId: input.owner.id, role: 'OWNER' } },
        owners: { create: { user: { connect: { id: input.owner.id } } } },
        ...(input.schedule?.length ? { schedules: { create: input.schedule } } : {}),
      },
      select: { id: true, legacyId: true, name: true, timezone: true },
    });
  }
  return org;
}

async function ensureMembership(tx: Tx, organizationId: string, userId: string, role: Exclude<MembershipRole, 'OWNER'>) {
  await tx.membership.createMany({ data: [{ organizationId, userId, role }], skipDuplicates: true });
}

async function ensureGroup(tx: Tx, organizationId: string, name: string): Promise<number> {
  const existing = await tx.groups.findFirst({ where: { organizationId, name }, select: { id: true } });
  if (existing) return existing.id;
  const created = await tx.groups.create({ data: { organizationId, name }, select: { id: true } });
  return created.id;
}

async function ensureResource(
  tx: Tx,
  input: {
    organizationId: string;
    name: string;
    category: ResourceCategory;
    description: string;
    characteristic: string;
    location: string;
    requiresApproval: boolean;
    roomId?: number | null;
    mobility?: EquipmentMobility | null;
    serviceMode?: SpecialistServiceMode | null;
    useOrganizationSchedule?: boolean;
    groupIds?: number[];
    responsibleLegacyIds?: number[];
    schedule?: { dayOfWeek: number; startMinute: number; endMinute: number }[];
  },
) {
  const existing = await tx.resource.findFirst({
    where: { organizationId: input.organizationId, name: input.name },
    select: { id: true, name: true },
  });
  if (existing) return existing;
  return tx.resource.create({
    data: {
      organizationId: input.organizationId,
      name: input.name,
      category: input.category,
      description: input.description,
      characteristic: input.characteristic,
      location: input.location,
      requiresApproval: input.requiresApproval,
      roomId: input.roomId ?? null,
      mobility: input.mobility ?? null,
      serviceMode: input.serviceMode ?? null,
      useOrganizationSchedule: input.useOrganizationSchedule ?? true,
      ...(input.groupIds?.length ? { resource_group: { create: input.groupIds.map(group_id => ({ group_id })) } } : {}),
      ...(input.responsibleLegacyIds?.length
        ? { resource_owner: { create: input.responsibleLegacyIds.map(user_id => ({ user_id })) } }
        : {}),
      ...(input.schedule?.length
        ? { schedules: { create: input.schedule.map(slot => ({ organizationId: input.organizationId, ...slot })) } }
        : {}),
    },
    select: { id: true, name: true },
  });
}

async function ensureSampleMedia(
  tx: Tx,
  createdFiles: string[],
  input: {
    organizationId: string;
    resourceId: number;
    createdById: string;
    files: { fileName: string; top: [number, number, number]; bottom: [number, number, number] }[];
  },
) {
  const count = await tx.resourceMedia.count({ where: { organizationId: input.organizationId, resourceId: input.resourceId } });
  if (count > 0) return;
  for (let index = 0; index < input.files.length; index++) {
    const spec = input.files[index];
    const bytes = makeSamplePng(spec.top, spec.bottom);
    const storageKey = await writeMediaFile('.png', bytes);
    createdFiles.push(storageKey);
    await tx.resourceMedia.create({
      data: {
        organizationId: input.organizationId,
        resourceId: input.resourceId,
        fileName: spec.fileName,
        mimeType: 'image/png',
        sizeBytes: bytes.byteLength,
        storageKey,
        sortOrder: index,
        createdById: input.createdById,
      },
    });
  }
}

async function ensureException(
  tx: Tx,
  input: {
    organizationId: string;
    resourceId: number;
    kind: ResourceExceptionKind;
    reason: string;
    startAt: Date;
    endAt: Date;
    createdById: string;
  },
) {
  const existing = await tx.resourceException.findFirst({
    where: { organizationId: input.organizationId, resourceId: input.resourceId, kind: input.kind, reason: input.reason },
    select: { id: true },
  });
  if (existing) return;
  await tx.resourceException.create({ data: input });
}

async function ensureBooking(
  tx: Tx,
  input: {
    requestId: string;
    organizationId: string;
    author: EnsuredUser;
    name: string;
    description: string;
    startAt: Date;
    endAt: Date;
    status: 'confirmed' | 'pending' | 'revision';
    version?: number;
    targetBookingId?: number | null;
    approvalDeadlineAt?: Date | null;
    revisionDeadlineAt?: Date | null;
    resources: {
      resourceId: number;
      approvalStatus: 'pending' | 'approved' | 'rejected';
      isAutomatic: boolean;
      decidedBy?: EnsuredUser | null;
      comment?: string | null;
    }[];
  },
) {
  const existing = await tx.booking.findUnique({ where: { requestId: input.requestId }, select: { id: true } });
  if (existing) return existing.id;

  const now = new Date();
  const created = await tx.booking.create({
    data: {
      organizationId: input.organizationId,
      assignedUserId: input.author.id,
      user_id: input.author.legacyId,
      requestId: input.requestId,
      name: input.name,
      description: input.description,
      time_start: input.startAt,
      time_end: input.endAt,
      version: input.version ?? 1,
      needsRevision: input.status === 'revision',
      targetBookingId: input.targetBookingId ?? null,
      approvalDeadlineAt: input.approvalDeadlineAt ?? null,
      revisionDeadlineAt: input.revisionDeadlineAt ?? null,
      booking_approve: { create: { is_aprove: input.status === 'confirmed' ? true : null } },
      booking_resource: {
        create: input.resources.map(r => ({
          resource_id: r.resourceId,
          approvalStatus: r.approvalStatus,
          isAutomatic: r.isAutomatic,
          decidedById: r.decidedBy?.id ?? null,
          decidedAt: r.approvalStatus === 'pending' ? null : now,
          decisionComment: r.comment ?? null,
        })),
      },
    },
    select: { id: true },
  });

  const logs = input.resources
    .filter(r => r.approvalStatus !== 'pending')
    .map(r => ({
      bookingId: created.id,
      version: input.version ?? 1,
      resourceId: r.resourceId,
      timeStart: input.startAt,
      timeEnd: input.endAt,
      decision: r.approvalStatus,
      isAutomatic: r.isAutomatic,
      actorId: r.decidedBy?.id ?? null,
      comment: r.comment ?? null,
    }));
  if (logs.length) await tx.bookingDecision.createMany({ data: logs });
  return created.id;
}

const uploadedFiles: string[] = [];

try {
  if (config.NODE_ENV === 'production') {
    throw new Error('Учебные данные предназначены для локальной разработки.');
  }
  const passwordHash = await hash(DEMO_PASSWORD, 12);
  const now = new Date();

  await prisma.$transaction(async tx => {
    const [elena, artem, maria, dmitry, olga, irina] = await Promise.all(
      DEMO_USERS.map(user => ensureUser(tx, user, passwordHash)),
    );

    const mediaOrg = await ensureOrganization(tx, {
      id: ORG_IDS.media,
      name: 'Медиацентр «Кадр»',
      inn: '2224098765',
      city: 'Барнаул',
      timezone: 'Asia/Barnaul',
      description: 'Съёмочные павильоны, камеры, световое оборудование и студийные специалисты.',
      discoverable: true,
      hasCustomSchedule: true,
      owner: elena,
      schedule: [0, 1, 2, 3, 4, 5].map(dayOfWeek => ({ dayOfWeek, startMinute: 8 * 60, endMinute: 21 * 60 })),
    });
    await ensureMembership(tx, mediaOrg.id, artem.id, 'ADMIN');
    await ensureMembership(tx, mediaOrg.id, maria.id, 'EMPLOYEE');
    await ensureMembership(tx, mediaOrg.id, dmitry.id, 'EMPLOYEE');

    const eduOrg = await ensureOrganization(tx, {
      id: ORG_IDS.edu,
      name: 'Учебный центр «Спектр»',
      inn: '7701234567',
      city: 'Москва',
      timezone: 'Europe/Moscow',
      description: 'Лекционные залы, мультимедийное оборудование и преподаватели.',
      discoverable: true,
      hasCustomSchedule: false,
      owner: olga,
    });
    await ensureMembership(tx, eduOrg.id, maria.id, 'ADMIN');
    await ensureMembership(tx, eduOrg.id, elena.id, 'EMPLOYEE');

    const labOrg = await ensureOrganization(tx, {
      id: ORG_IDS.lab,
      name: 'Инженерная лаборатория «Вектор»',
      inn: null,
      city: 'Новосибирск',
      timezone: 'Asia/Novosibirsk',
      description: 'Испытательные стенды, измерительные приборы и сертифицированные инженеры.',
      discoverable: false,
      hasCustomSchedule: true,
      owner: artem,
      schedule: [0, 1, 2, 3, 4].map(dayOfWeek => ({ dayOfWeek, startMinute: 8 * 60, endMinute: 18 * 60 })),
    });
    await ensureMembership(tx, labOrg.id, dmitry.id, 'EMPLOYEE');

    // Groups and resources: Медиацентр «Кадр»
    const gShoot = await ensureGroup(tx, mediaOrg.id, 'Съёмка');
    const gLight = await ensureGroup(tx, mediaOrg.id, 'Студийный свет');
    const gStaff = await ensureGroup(tx, mediaOrg.id, 'Специалисты');

    const studio = await ensureResource(tx, {
      organizationId: mediaOrg.id,
      name: 'Фотостудия «Белая»',
      category: 'room',
      description: 'Основной съёмочный павильон с угловой циклорамой.',
      characteristic: '85 м², циклорама 5×4 м, постоянный свет Profoto 3×500 Вт',
      location: 'Корпус А, 2 этаж',
      requiresApproval: false,
      groupIds: [gShoot],
    });
    const camera = await ensureResource(tx, {
      organizationId: mediaOrg.id,
      name: 'Камера Sony α7 IV',
      category: 'equipment',
      description: 'Универсальный комплект для фото- и 4K-видеосъёмки.',
      characteristic: 'Полнокадровая 33 Мп, 24–70 мм GM II, 2 батареи, 2×CFexpress 128 ГБ',
      location: 'Операторская, шкаф 2',
      requiresApproval: true,
      roomId: studio.id,
      mobility: 'portable',
      groupIds: [gShoot],
      responsibleLegacyIds: [maria.legacyId],
    });
    const lightKit = await ensureResource(tx, {
      organizationId: mediaOrg.id,
      name: 'Свет Aputure 600d Pro',
      category: 'equipment',
      description: 'Мощный дневной источник с софтбоксом и стойкой.',
      characteristic: '600 Вт, CRI 96+, байонет Bowens, софтбокс 120 см, C-stand',
      location: 'Корпус А, 2 этаж',
      requiresApproval: false,
      roomId: studio.id,
      mobility: 'portable',
      groupIds: [gShoot, gLight],
    });
    const photographer = await ensureResource(tx, {
      organizationId: mediaOrg.id,
      name: 'Фотограф студии',
      category: 'specialist',
      description: 'Штатный фотограф для предметной и репортажной съёмки.',
      characteristic: 'Предметная съёмка, портрет, базовая цветокоррекция (Пн–Пт 10:00–18:00)',
      location: 'Павильон «Кадр»',
      requiresApproval: true,
      roomId: studio.id,
      serviceMode: 'office',
      useOrganizationSchedule: false,
      groupIds: [gShoot, gStaff],
      responsibleLegacyIds: [maria.legacyId],
      schedule: [0, 1, 2, 3, 4].map(dayOfWeek => ({ dayOfWeek, startMinute: 10 * 60, endMinute: 18 * 60 })),
    });
    const soundBooth = await ensureResource(tx, {
      organizationId: mediaOrg.id,
      name: 'Звуковая кабина',
      category: 'zone',
      description: 'Изолированная зона для записи подкастов и озвучки.',
      characteristic: 'Шумоизоляция −42 дБ, 4×Shure SM7B, микшер RØDECaster Pro II (Вт–Сб 10:00–20:00)',
      location: 'Корпус А, 1 этаж',
      requiresApproval: false,
      roomId: null,
      useOrganizationSchedule: false,
      groupIds: [gShoot],
      schedule: [1, 2, 3, 4, 5].map(dayOfWeek => ({ dayOfWeek, startMinute: 10 * 60, endMinute: 20 * 60 })),
    });

    await ensureSampleMedia(tx, uploadedFiles, {
      organizationId: mediaOrg.id,
      resourceId: studio.id,
      createdById: elena.id,
      files: [{ fileName: 'studio-white.png', top: [50, 123, 142], bottom: [173, 217, 230] }],
    });
    await ensureSampleMedia(tx, uploadedFiles, {
      organizationId: mediaOrg.id,
      resourceId: camera.id,
      createdById: elena.id,
      files: [
        { fileName: 'sony-a7iv-body.png', top: [74, 72, 86], bottom: [106, 105, 137] },
        { fileName: 'sony-24-70-kit.png', top: [30, 82, 102], bottom: [214, 213, 218] },
      ],
    });
    await ensureSampleMedia(tx, uploadedFiles, {
      organizationId: mediaOrg.id,
      resourceId: photographer.id,
      createdById: elena.id,
      files: [{ fileName: 'studio-photographer.png', top: [106, 105, 137], bottom: [220, 210, 235] }],
    });

    // Resources: Учебный центр «Спектр»
    const gEduRooms = await ensureGroup(tx, eduOrg.id, 'Аудитории');
    const gEduAv = await ensureGroup(tx, eduOrg.id, 'Презентации');
    const hall = await ensureResource(tx, {
      organizationId: eduOrg.id,
      name: 'Аудитория 204',
      category: 'room',
      description: 'Большая учебная аудитория с системой ВКС.',
      characteristic: 'Вместимость 40 мест, маркерная стена, ВКС Poly',
      location: 'Главный корпус, 2 этаж',
      requiresApproval: false,
      groupIds: [gEduRooms],
    });
    await ensureResource(tx, {
      organizationId: eduOrg.id,
      name: 'Проектор Epson EB-L520U',
      category: 'equipment',
      description: 'Потолочный лазерный проектор для лекций.',
      characteristic: 'WUXGA 1920×1200, 5200 лм, HDMI, DisplayPort, HDBaseT',
      location: 'Аудитория 204',
      requiresApproval: false,
      roomId: hall.id,
      mobility: 'stationary',
      groupIds: [gEduAv],
    });
    const lecturerRes = await ensureResource(tx, {
      organizationId: eduOrg.id,
      name: 'Преподаватель-методист',
      category: 'specialist',
      description: 'Ведущий практикумов по проектированию продуктов.',
      characteristic: 'Профиль: UX/UI, очные и онлайн-интенсивы, разбор кейсов',
      location: 'Аудитория 204 / Zoom',
      requiresApproval: true,
      serviceMode: 'hybrid',
      responsibleLegacyIds: [olga.legacyId],
    });

    // Resources: Инженерная лаборатория «Вектор»
    const bench = await ensureResource(tx, {
      organizationId: labOrg.id,
      name: 'Испытательный стенд «ВЭДС-500»',
      category: 'zone',
      description: 'Вибростенд для ресурсных и транспортных испытаний.',
      characteristic: 'Диапазон 5–2000 Гц, усилие до 500 Н, протокол в CSV',
      location: 'Испытательный бокс 3',
      requiresApproval: true,
      responsibleLegacyIds: [artem.legacyId],
    });
    const scope = await ensureResource(tx, {
      organizationId: labOrg.id,
      name: 'Осциллограф Keysight DSOX1204G',
      category: 'equipment',
      description: 'Цифровой 4-канальный осциллограф с генератором.',
      characteristic: '100 МГц, точность ±1,5 %, 4 активных щупа в кейсе',
      location: 'Лаборатория электроники',
      requiresApproval: false,
      mobility: 'portable',
    });
    const engineer = await ensureResource(tx, {
      organizationId: labOrg.id,
      name: 'Инженер-метролог',
      category: 'specialist',
      description: 'Настройка стенда и контроль измерительной цепи.',
      characteristic: 'Квалификация: поверка СИ, допуск III категории',
      location: 'Испытательный бокс 3',
      requiresApproval: true,
      serviceMode: 'office',
      responsibleLegacyIds: [artem.legacyId],
    });

    // Time anchor in Asia/Barnaul
    const clock = zoneClock(now, 'Asia/Barnaul');
    const barnaulToday = `${clock.year}-${clock.month}-${clock.day}`;
    const barnaulHour = Number(clock.hour);
    const day1 = nextWorkday(barnaulToday, 1);
    const day2 = nextWorkday(day1, 1);
    const courseDay = weekday(barnaulToday) < 5 && barnaulHour < 16 ? barnaulToday : day1;
    const courseStart = zonedInstant(courseDay, courseDay === barnaulToday ? '17:00' : '08:30', 'Asia/Barnaul');
    const courseEnd = zonedInstant(courseDay, courseDay === barnaulToday ? '19:00' : '10:30', 'Asia/Barnaul');

    // Exception on day1 (visible in calendar & resource cards)
    await ensureException(tx, {
      organizationId: mediaOrg.id,
      resourceId: soundBooth.id,
      kind: 'repair',
      reason: 'Плановая замена акустических панелей',
      startAt: zonedInstant(day1, '13:00', 'Asia/Barnaul'),
      endAt: zonedInstant(day1, '15:00', 'Asia/Barnaul'),
      createdById: artem.id,
    });

    // 1. Confirmed booking (auto resources)
    await ensureBooking(tx, {
      requestId: BOOKING_REQUEST_IDS.mediaTodayCourse,
      organizationId: mediaOrg.id,
      author: dmitry,
      name: 'Съёмка нового курса',
      description: 'Запись вводных уроков в основном павильоне.',
      startAt: courseStart,
      endAt: courseEnd,
      status: 'confirmed',
      resources: [
        { resourceId: studio.id, approvalStatus: 'approved', isAutomatic: true },
        { resourceId: lightKit.id, approvalStatus: 'approved', isAutomatic: true },
      ],
    });

    // 2. Pending booking awaiting manual approval on camera
    const pendingBookingId = await ensureBooking(tx, {
      requestId: BOOKING_REQUEST_IDS.mediaPendingPodcast,
      organizationId: mediaOrg.id,
      author: elena,
      name: 'Видеоподкаст с гостем',
      description: 'Павильон подтверждён автоматически, камера ожидает ответственного.',
      startAt: zonedInstant(day1, '11:30', 'Asia/Barnaul'),
      endAt: zonedInstant(day1, '13:30', 'Asia/Barnaul'),
      status: 'pending',
      approvalDeadlineAt: new Date(now.getTime() + 24 * 3_600_000),
      resources: [
        { resourceId: studio.id, approvalStatus: 'approved', isAutomatic: true },
        { resourceId: camera.id, approvalStatus: 'pending', isAutomatic: false },
      ],
    });

    // 3. Revision booking: rejected specialist while studio approval stays preserved
    const revisionBookingId = await ensureBooking(tx, {
      requestId: BOOKING_REQUEST_IDS.mediaRevisionCatalog,
      organizationId: mediaOrg.id,
      author: dmitry,
      name: 'Предметная съёмка каталога',
      description: 'Можно заменить специалиста или убрать его из заявки.',
      startAt: zonedInstant(day1, '14:00', 'Asia/Barnaul'),
      endAt: zonedInstant(day1, '16:00', 'Asia/Barnaul'),
      status: 'revision',
      revisionDeadlineAt: new Date(now.getTime() + 24 * 3_600_000),
      resources: [
        { resourceId: studio.id, approvalStatus: 'approved', isAutomatic: true },
        {
          resourceId: photographer.id,
          approvalStatus: 'rejected',
          isAutomatic: false,
          decidedBy: maria,
          comment: 'Занят на выездной съёмке до 17:00',
        },
      ],
    });

    // 4. Confirmed booking + active edit draft (revision on confirmed booking)
    const targetBookingId = await ensureBooking(tx, {
      requestId: BOOKING_REQUEST_IDS.mediaConfirmedTarget,
      organizationId: mediaOrg.id,
      author: elena,
      name: 'Интенсив по свету',
      description: 'Действующая подтверждённая бронь на день 2.',
      startAt: zonedInstant(day2, '10:00', 'Asia/Barnaul'),
      endAt: zonedInstant(day2, '12:00', 'Asia/Barnaul'),
      status: 'confirmed',
      resources: [
        { resourceId: studio.id, approvalStatus: 'approved', isAutomatic: true },
        { resourceId: lightKit.id, approvalStatus: 'approved', isAutomatic: true },
      ],
    });
    await ensureBooking(tx, {
      requestId: BOOKING_REQUEST_IDS.mediaConfirmedEdit,
      organizationId: mediaOrg.id,
      author: elena,
      name: 'Интенсив по свету (с камерой)',
      description: 'Запрос на перенос времени и добавление камеры Sony α7 IV.',
      startAt: zonedInstant(day2, '13:00', 'Asia/Barnaul'),
      endAt: zonedInstant(day2, '15:00', 'Asia/Barnaul'),
      status: 'pending',
      version: 2,
      targetBookingId,
      approvalDeadlineAt: new Date(now.getTime() + 24 * 3_600_000),
      resources: [
        { resourceId: studio.id, approvalStatus: 'approved', isAutomatic: true },
        { resourceId: lightKit.id, approvalStatus: 'approved', isAutomatic: true },
        { resourceId: camera.id, approvalStatus: 'pending', isAutomatic: false },
      ],
    });

    // Secondary org bookings
    const mskDay = nextWorkday(`${zoneClock(now, 'Europe/Moscow').year}-${zoneClock(now, 'Europe/Moscow').month}-${zoneClock(now, 'Europe/Moscow').day}`, 1);
    await ensureBooking(tx, {
      requestId: BOOKING_REQUEST_IDS.eduPendingLecture,
      organizationId: eduOrg.id,
      author: elena,
      name: 'Практикум по прототипированию',
      description: 'Вводная лекция для новой группы.',
      startAt: zonedInstant(mskDay, '11:00', 'Europe/Moscow'),
      endAt: zonedInstant(mskDay, '13:00', 'Europe/Moscow'),
      status: 'pending',
      approvalDeadlineAt: new Date(now.getTime() + 24 * 3_600_000),
      resources: [
        { resourceId: hall.id, approvalStatus: 'approved', isAutomatic: true },
        { resourceId: lecturerRes.id, approvalStatus: 'pending', isAutomatic: false },
      ],
    });

    const nskDay = nextWorkday(`${zoneClock(now, 'Asia/Novosibirsk').year}-${zoneClock(now, 'Asia/Novosibirsk').month}-${zoneClock(now, 'Asia/Novosibirsk').day}`, 1);
    await ensureBooking(tx, {
      requestId: BOOKING_REQUEST_IDS.labPendingTest,
      organizationId: labOrg.id,
      author: dmitry,
      name: 'Испытания блока питания rev.B',
      description: 'Проверка виброустойчивости и пульсаций под нагрузкой.',
      startAt: zonedInstant(nskDay, '10:00', 'Asia/Novosibirsk'),
      endAt: zonedInstant(nskDay, '12:00', 'Asia/Novosibirsk'),
      status: 'pending',
      approvalDeadlineAt: new Date(now.getTime() + 24 * 3_600_000),
      resources: [
        { resourceId: scope.id, approvalStatus: 'approved', isAutomatic: true },
        { resourceId: bench.id, approvalStatus: 'pending', isAutomatic: false },
        { resourceId: engineer.id, approvalStatus: 'pending', isAutomatic: false },
      ],
    });

    // Pending join request & initial notifications
    await tx.joinRequest.createMany({
      data: [{ organizationId: mediaOrg.id, userId: irina.id, status: 'PENDING' }],
      skipDuplicates: true,
    });

    const existingNotifCount = await tx.notification.count({ where: { organizationId: mediaOrg.id } });
    if (existingNotifCount === 0) {
      await tx.notification.createMany({
        data: [
          {
            organizationId: mediaOrg.id,
            userId: maria.id,
            type: 'booking_approval_needed',
            title: 'Требуется согласование: «Видеоподкаст с гостем»',
            body: 'Запрошена камера Sony α7 IV. Ожидается решение ответственного.',
            bookingId: pendingBookingId,
          },
          {
            organizationId: mediaOrg.id,
            userId: dmitry.id,
            type: 'booking_revision_required',
            title: 'Требуется исправление: «Предметная съёмка каталога»',
            body: 'Фотограф студии недоступен в выбранное время. Утверждённая студия сохранена.',
            bookingId: revisionBookingId,
          },
          {
            organizationId: mediaOrg.id,
            userId: elena.id,
            type: 'join_request_created',
            title: 'Новая заявка на вступление',
            body: 'Ирина Новикова подала заявку на вступление в «Медиацентр «Кадр»».',
          },
        ],
      });
    }
  });

  console.log('Демонстрационные организации и сценарии готовы.');
  console.log(`Владелец медиацентра / сотрудник учебного центра: demo@rezervika.example / ${DEMO_PASSWORD}`);
  console.log(`Администратор медиацентра / владелец лаборатории: admin@rezervika.example / ${DEMO_PASSWORD}`);
  console.log(`Ответственный по технике / админ учебного центра: responsible@rezervika.example / ${DEMO_PASSWORD}`);
  console.log(`Сотрудник: staff@rezervika.example / ${DEMO_PASSWORD}`);
} catch (error) {
  if (uploadedFiles.length) await deleteMediaFiles(uploadedFiles);
  throw error;
} finally {
  await prisma.$disconnect();
}
