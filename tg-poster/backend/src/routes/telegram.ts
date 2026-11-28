import { Router } from "express";
import { Api } from "telegram";
import { requireAuth, AuthRequest } from "../middleware/auth";
import { User } from "../models/User";
import { getAccountDialogs, makeTgClient } from "../services/runner";

const router = Router();
router.use(requireAuth);

interface PendingAuth {
    apiId: number;
    apiHash: string;
    phone: string;
    phoneCodeHash: string;
    sessionString: string;
}

const pendingMap = new Map<string, PendingAuth>();

function formatTgError(err: any, fallback: string): { status: number; message: string } {
    const raw = String(err?.errorMessage || err?.message || "");
    if (raw.includes("TIMEOUT")) {
        return {
            status: 408,
            message: "Telegram serveriga ulanish vaqti tugadi (TIMEOUT). Internet/VPN holatini tekshiring.",
        };
    }
    return {
        status: 400,
        message: raw || fallback,
    };
}

router.get("/status", async (req: AuthRequest, res) => {
    try {
        const dbUser = await User.findById(req.user!.id);
        const hasSession = Boolean(String(dbUser?.tgSession || "").trim());
        res.json({
            ok: true,
            connected: hasSession,
            apiId: dbUser?.tgApiId || null,
            hasApiHash: Boolean(String(dbUser?.tgApiHash || "").trim()),
        });
    } catch (err: any) {
        res.status(500).json({ error: err?.message || "Status olishda xato" });
    }
});

router.post("/send-code", async (req: AuthRequest, res) => {
    let client: ReturnType<typeof makeTgClient> | null = null;
    try {
        const { apiId, apiHash, phone } = req.body;
        const numericId = Number(apiId);
        const cleanHash = String(apiHash || "").trim();
        const cleanPhone = String(phone || "").trim();

        if (!numericId || !cleanHash || !cleanPhone) {
            res.status(400).json({ error: "apiId, apiHash va phone majburiy" });
            return;
        }

        client = makeTgClient(numericId, cleanHash, "");
        await client.connect();

        const sent = await client.sendCode(
            { apiId: numericId, apiHash: cleanHash },
            cleanPhone
        );

        const sessionString = client.session.save() as unknown as string;
        await client.disconnect().catch(() => {});

        const loginKey = `${req.user!.id}-${Date.now()}`;
        pendingMap.set(loginKey, {
            apiId: numericId,
            apiHash: cleanHash,
            phone: cleanPhone,
            phoneCodeHash: sent.phoneCodeHash,
            sessionString,
        });

        res.json({
            ok: true,
            loginKey,
            phoneCodeHash: sent.phoneCodeHash,
            message: "Kod Telegramga yuborildi",
        });
    } catch (err: any) {
        if (client) await client.disconnect().catch(() => {});
        const formatted = formatTgError(err, "Kod yuborishda xato");
        res.status(formatted.status).json({ error: formatted.message, message: formatted.message });
    }
});

router.post("/verify-code", async (req: AuthRequest, res) => {
    let client: ReturnType<typeof makeTgClient> | null = null;
    try {
        const { loginKey, code, password } = req.body;
        const pending = pendingMap.get(loginKey);
        if (!pending) {
            res.status(400).json({ error: "Kod sessiyasi eskirgan, qayta yuboring" });
            return;
        }

        client = makeTgClient(
            pending.apiId,
            pending.apiHash,
            pending.sessionString
        );
        await client.connect();

        try {
            await client.invoke(
                new Api.auth.SignIn({
                    phoneNumber: pending.phone,
                    phoneCodeHash: pending.phoneCodeHash,
                    phoneCode: String(code).trim(),
                })
            );
        } catch (err: any) {
            if (err?.errorMessage === "SESSION_PASSWORD_NEEDED") {
                if (!password) {
                    await client.disconnect().catch(() => {});
                    res.status(401).json({
                        needPassword: true,
                        error: "2FA parolni kiriting",
                    });
                    return;
                }
                const srp = await client.invoke(new Api.account.GetPassword());
                const { computeCheck } = await import("telegram/Password");
                const check = await computeCheck(srp, String(password));
                await client.invoke(new Api.auth.CheckPassword({ password: check }));
            } else {
                await client.disconnect().catch(() => {});
                throw err;
            }
        }

        const finalSession = client.session.save() as unknown as string;
        await client.disconnect().catch(() => {});
        pendingMap.delete(loginKey);

        await User.findByIdAndUpdate(req.user!.id, {
            tgApiId: pending.apiId,
            tgApiHash: pending.apiHash,
            tgSession: finalSession,
        });

        res.json({ ok: true, message: "Telegram akkaunt muvaffaqiyatli ulandi" });
    } catch (err: any) {
        if (client) await client.disconnect().catch(() => {});
        const formatted = formatTgError(err, "Tasdiqlashda xato");
        res.status(formatted.status).json({ error: formatted.message, message: formatted.message });
    }
});

async function handleFetchDialogs(req: AuthRequest, res: any) {
    try {
        const dbUser = await User.findById(req.user!.id);
        const body = req.body || {};
        const query = req.query || {};

        const rawApiId = body.apiId ?? body.api_id ?? query.apiId ?? dbUser?.tgApiId;
        const rawApiHash = body.apiHash ?? body.api_hash ?? query.apiHash ?? dbUser?.tgApiHash;

        const apiId = Number(rawApiId || 0);
        const apiHash = String(rawApiHash || "").trim();

        console.log("[/api/telegram/dialogs] kelgan ma'lumot:", {
            method: req.method,
            userId: req.user?.id,
            body: req.body,
            query: req.query,
            dbApiId: dbUser?.tgApiId,
            dbHasApiHash: Boolean(dbUser?.tgApiHash),
            dbHasSession: Boolean(dbUser?.tgSession),
            resolvedApiId: apiId,
            resolvedApiHash: apiHash ? `${apiHash.slice(0, 6)}...` : "",
        });

        if (!apiId || !apiHash) {
            res.status(400).json({
                error: "API ID va API Hash kiriting",
                message: "API ID va API Hash kiriting",
            });
            return;
        }

        if (dbUser && (dbUser.tgApiId !== apiId || dbUser.tgApiHash !== apiHash)) {
            await User.findByIdAndUpdate(req.user!.id, {
                tgApiId: apiId,
                tgApiHash: apiHash,
            });
        }

        const sessionString = String(body.sessionString ?? dbUser?.tgSession ?? "").trim();
        if (!sessionString) {
            res.status(400).json({
                error: "API ID va API Hash qabul qilindi, lekin Telegram sessiya (tgSession) topilmadi.",
                message: "API ID va API Hash qabul qilindi, lekin Telegram sessiya (tgSession) topilmadi.",
            });
            return;
        }

        const data = await getAccountDialogs({ apiId, apiHash, sessionString });
        res.json({ ok: true, ...data });
    } catch (err: any) {
        const formatted = formatTgError(err, "Dialoglarni olishda xato");
        res.status(formatted.status).json({ error: formatted.message, message: formatted.message });
    }
}

router.post("/dialogs", handleFetchDialogs);
router.get("/dialogs", handleFetchDialogs);

export default router;