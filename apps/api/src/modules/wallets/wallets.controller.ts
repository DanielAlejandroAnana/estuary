import { randomBytes } from "node:crypto";

import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Inject,
  NotFoundException,
  Param,
  Post,
} from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import {
  cip30HexToBech32,
  parseBigIntString,
  utf8ToHex,
  type WalletAssociationDto,
  type WalletChallengeDto,
} from "@estuary/shared";
import { desc, eq, or } from "drizzle-orm";

import { ChainProviderService } from "../../core/chain-provider.service.js";
import { DrizzleService } from "../../core/drizzle.service.js";
import { smartIntents, walletAssociations } from "../../core/schema.js";

@ApiTags("Wallets (CIP-30 / Lace)")
@Controller("api/v1/wallets")
export class WalletsController {
  constructor(
    @Inject(DrizzleService) private readonly drizzle: DrizzleService,
    @Inject(ChainProviderService) private readonly chainProvider: ChainProviderService,
  ) {}

  private toDto(row: typeof walletAssociations.$inferSelect): WalletAssociationDto {
    const expectedNetworkId = this.chainProvider.getExpectedNetworkId();
    return {
      bech32Address: row.bech32Address,
      rawHexAddress: row.rawHexAddress,
      paymentKeyHash: row.paymentKeyHash,
      walletName: row.walletName,
      networkId: row.networkId,
      expectedNetworkId,
      networkMismatch: row.networkId !== expectedNetworkId,
      balanceLovelace: row.balanceLovelace,
      verified: row.verified,
      connectedAt: row.connectedAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  @Post("challenge")
  async challenge(
    @Body() body: { rawHexAddress: string; walletName?: string },
  ): Promise<WalletChallengeDto> {
    if (!body?.rawHexAddress) {
      throw new BadRequestException("rawHexAddress is required");
    }
    let decoded: ReturnType<typeof cip30HexToBech32>;
    try {
      decoded = cip30HexToBech32(body.rawHexAddress);
    } catch (err) {
      throw new BadRequestException(
        err instanceof Error ? err.message : "Invalid CIP-30 hex address",
      );
    }
    const walletName = (body.walletName ?? "lace").trim() || "lace";
    const nonce = randomBytes(16).toString("hex");
    const message = [
      "Estuary Wallet Association",
      `Wallet: ${walletName}`,
      `Address: ${decoded.bech32}`,
      `Nonce: ${nonce}`,
    ].join("\n");

    const now = new Date();
    await this.drizzle.db
      .insert(walletAssociations)
      .values({
        bech32Address: decoded.bech32,
        rawHexAddress: body.rawHexAddress.toLowerCase(),
        paymentKeyHash: decoded.paymentKeyHash,
        walletName,
        networkId: decoded.networkId,
        balanceLovelace: "0",
        verified: false,
        lastNonce: nonce,
        connectedAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: walletAssociations.bech32Address,
        set: {
          rawHexAddress: body.rawHexAddress.toLowerCase(),
          paymentKeyHash: decoded.paymentKeyHash,
          walletName,
          lastNonce: nonce,
          updatedAt: now,
        },
      });

    return {
      bech32Address: decoded.bech32,
      nonce,
      message,
      payloadHex: utf8ToHex(message),
    };
  }

  @Post("associate")
  async associate(
    @Body()
    body: {
      rawHexAddress: string;
      walletName?: string;
      networkId?: number;
      balanceLovelace?: string;
      nonce?: string;
      cip8Signature?: { key: string; signature: string };
    },
  ): Promise<WalletAssociationDto> {
    if (!body?.rawHexAddress) {
      throw new BadRequestException("rawHexAddress is required");
    }
    let decoded: ReturnType<typeof cip30HexToBech32>;
    try {
      decoded = cip30HexToBech32(body.rawHexAddress);
    } catch (err) {
      throw new BadRequestException(
        err instanceof Error ? err.message : "Invalid CIP-30 hex address",
      );
    }

    const walletName = (body.walletName ?? "lace").trim() || "lace";
    const networkId =
      typeof body.networkId === "number" ? body.networkId : decoded.networkId;
    const balance = body.balanceLovelace
      ? parseBigIntString(body.balanceLovelace, "balanceLovelace").toString()
      : "0";

    const [existing] = await this.drizzle.db
      .select()
      .from(walletAssociations)
      .where(eq(walletAssociations.bech32Address, decoded.bech32));

    const sigValidShape = Boolean(
      body.cip8Signature?.key?.trim() && body.cip8Signature?.signature?.trim(),
    );
    const nonceMatches =
      Boolean(body.nonce) && existing?.lastNonce === body.nonce;
    const verified = sigValidShape && nonceMatches;
    const signatureCbor = verified
      ? JSON.stringify(body.cip8Signature)
      : existing?.signatureCbor ?? null;

    const now = new Date();
    const [saved] = await this.drizzle.db
      .insert(walletAssociations)
      .values({
        bech32Address: decoded.bech32,
        rawHexAddress: body.rawHexAddress.toLowerCase(),
        paymentKeyHash: decoded.paymentKeyHash,
        walletName,
        networkId,
        balanceLovelace: balance,
        verified,
        lastNonce: verified ? null : existing?.lastNonce ?? null,
        signatureCbor,
        connectedAt: existing?.connectedAt ?? now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: walletAssociations.bech32Address,
        set: {
          rawHexAddress: body.rawHexAddress.toLowerCase(),
          paymentKeyHash: decoded.paymentKeyHash,
          walletName,
          networkId,
          balanceLovelace: balance,
          verified: verified || Boolean(existing?.verified),
          lastNonce: verified ? null : existing?.lastNonce ?? null,
          signatureCbor,
          updatedAt: now,
        },
      })
      .returning();

    return this.toDto(saved!);
  }

  @Get()
  async list(): Promise<WalletAssociationDto[]> {
    const rows = await this.drizzle.db
      .select()
      .from(walletAssociations)
      .orderBy(desc(walletAssociations.updatedAt));
    return rows.map((r) => this.toDto(r));
  }

  @Get(":address")
  async getOne(@Param("address") address: string) {
    const [row] = await this.drizzle.db
      .select()
      .from(walletAssociations)
      .where(eq(walletAssociations.bech32Address, address));
    if (!row) {
      throw new NotFoundException(`Wallet association ${address} not found`);
    }
    const intents = await this.drizzle.db
      .select()
      .from(smartIntents)
      .where(
        row.paymentKeyHash
          ? or(
              eq(smartIntents.ownerCred, row.bech32Address),
              eq(smartIntents.ownerCred, row.paymentKeyHash),
            )
          : eq(smartIntents.ownerCred, row.bech32Address),
      );
    return { wallet: this.toDto(row), intents };
  }

  @Delete(":address")
  async dissociate(@Param("address") address: string) {
    await this.drizzle.db
      .delete(walletAssociations)
      .where(eq(walletAssociations.bech32Address, address));
    return { bech32Address: address, dissociated: true };
  }
}
