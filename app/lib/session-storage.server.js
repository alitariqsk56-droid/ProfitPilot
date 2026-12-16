import { Session } from "@shopify/shopify-api";

/**
 * Shopify session storage backed by the app's existing Prisma client.
 * This avoids the Node-oriented @shopify/shopify-app-session-storage-prisma
 * package while keeping sessions in Neon through PrismaNeon.
 */
export class NeonPrismaSessionStorage {
  constructor(prisma) {
    this.prisma = prisma;
  }

  sessionToRow(session) {
    const {
      onlineAccessInfo,
      ...sessionData
    } = session.toObject();

    const user = onlineAccessInfo?.associated_user;

    return {
      ...sessionData,
      userId: user?.id != null ? BigInt(String(user.id)) : null,
      firstName: user?.first_name ?? null,
      lastName: user?.last_name ?? null,
      email: user?.email ?? null,
      accountOwner: user?.account_owner ?? false,
      locale: user?.locale ?? null,
      collaborator: user?.collaborator ?? false,
      emailVerified: user?.email_verified ?? false,
    };
  }

  rowToSession(row) {
    const {
      userId,
      firstName,
      lastName,
      email,
      accountOwner,
      locale,
      collaborator,
      emailVerified,
      ...sessionData
    } = row;

    const hasUser = userId !== null && userId !== undefined;

    return new Session({
      ...sessionData,
      ...(hasUser
        ? {
            onlineAccessInfo: {
              associated_user: {
                id: Number(userId),
                first_name: firstName,
                last_name: lastName,
                email,
                locale,
                account_owner: accountOwner,
                collaborator,
                email_verified: emailVerified,
              },
            },
          }
        : {}),
    });
  }

  async storeSession(session) {
    const data = this.sessionToRow(session);
    await this.prisma.session.upsert({
      where: { id: session.id },
      create: data,
      update: data,
    });
    return true;
  }

  async loadSession(id) {
    const row = await this.prisma.session.findUnique({ where: { id } });
    return row ? this.rowToSession(row) : undefined;
  }

  async deleteSession(id) {
    await this.prisma.session.deleteMany({ where: { id } });
    return true;
  }

  async deleteSessions(ids) {
    if (ids.length === 0) return true;
    await this.prisma.session.deleteMany({ where: { id: { in: ids } } });
    return true;
  }

  async findSessionsByShop(shop) {
    const rows = await this.prisma.session.findMany({ where: { shop } });
    return rows.map((row) => this.rowToSession(row));
  }
}
