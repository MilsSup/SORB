import { HTTPException } from 'hono/http-exception';
import { Prisma } from '../generated/prisma/client.js';
import { prisma } from '../lib/prisma.js';

export async function membershipTransaction<T>(operation: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await prisma.$transaction(operation, { isolationLevel: 'Serializable' });
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2034') throw error;
      if (attempt >= 3) throw new HTTPException(409, { message: 'Данные изменились. Повторите операцию.' });
    }
  }
}
