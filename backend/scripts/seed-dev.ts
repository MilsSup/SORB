import { hash } from 'bcryptjs';
import { config } from '../src/config.js';
import { prisma } from '../src/lib/prisma.js';

const userId = 'e498ddc0-9ed8-4786-a874-890ef3011b58';
const organizationId = '547e5c50-8c19-43ce-9e67-5a64278e5e34';
const email = 'demo@rezervika.example';
const password = 'Rezervika-dev-2026!';

try {
  if (config.NODE_ENV === 'production') throw new Error('Учебные данные предназначены для локальной разработки.');
  const passwordHash = await hash(password, 12);
  await prisma.$transaction(async tx => {
    await tx.user.upsert({
      where: { id: userId }, update: {},
      create: { id: userId, email, name: 'Тестовый пользователь', passwordHash },
    });
    await tx.organization.upsert({
      where: { id: organizationId }, update: {},
      create: {
        id: organizationId, name: 'Тестовая организация Резервика', timezone: 'Asia/Barnaul',
        memberships: { create: { userId, role: 'OWNER' } },
        owners: { create: { user: { connect: { id: userId } } } },
      },
    });
    const resources = [
      { name: 'Переговорная для тестирования', category: 'room' as const, location: 'Первый этаж' },
      { name: 'Проектор для тестирования', category: 'equipment' as const, location: 'Первый этаж' },
      { name: 'Студия для тестирования', category: 'room' as const, location: 'Второй этаж' },
    ];
    for (const resource of resources) {
      const exists = await tx.resource.findFirst({ where: { organizationId, name: resource.name }, select: { id: true } });
      if (!exists) await tx.resource.create({ data: { ...resource, organizationId, requiresApproval: false } });
    }
  });
  console.log('Учебная организация и ресурсы готовы.');
  console.log(`Email: ${email}`);
  console.log(`Пароль для новой учебной записи: ${password}`);
} finally {
  await prisma.$disconnect();
}
