import fs from "fs";
import path from "path";
import { TelegramClient } from "telegram";
import { StringSession } from "telegram/sessions";
import { Task, ITask } from "../models/Task";
import { User } from "../models/User";

const activeTimers = new Map<string, NodeJS.Timeout>();

export interface NormalizedDialog {
    id: string;
    title: string;
    username: string | null;
    type: "group" | "supergroup" | "channel" | "user";
}

function resolveLocalMediaPaths(task: any): string[] {
    const rawList: string[] =
        Array.isArray(task.images) && task.images.length > 0
            ? task.images
            : Array.isArray(task.imagePaths) && task.imagePaths.length > 0
                ? task.imagePaths
                : task.imagePath
                    ? [task.imagePath]
                    : [];

    return rawList
        .map((p) => {
            const clean = String(p).replace(/\\/g, "/").replace(/^\/+/, "");
            const rel = clean.startsWith("uploads/") ? clean : `uploads/${clean}`;
            return path.join(process.cwd(), rel);
        })
        .filter((fullPath) => fs.existsSync(fullPath));
}

function extractTaskTargets(task: any): string[] {
    const list: string[] = [];

    if (Array.isArray(task?.targets)) {
        for (const item of task.targets) {
            const val =
                typeof item === "string"
                    ? item.trim()
                    : String(item?.id ?? item?.chatId ?? item?.peerId ?? "").trim();
            if (val) list.push(val);
        }
    }

    if (list.length === 0 && task?.groupId) {
        const fallback = String(task.groupId).trim();
        if (fallback) list.push(fallback);
    }

    return Array.from(new Set(list));
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

export function makeTgClient(
    apiId: number,
    apiHash: string,
    sessionString = "",
    options?: { noUpdates?: boolean }
): TelegramClient {
    const client = new TelegramClient(
        new StringSession(sessionString),
        apiId,
        apiHash,
        {
            connectionRetries: 4,
            retryDelay: 500,
            timeout: 20,
            autoReconnect: false,
        }
    );

    if (options?.noUpdates) {
        const anyClient = client as unknown as {
            _updateLoop?: () => Promise<void>;
            addEventHandler?: (...args: unknown[]) => void;
        };
        anyClient._updateLoop = async () => {};
    }

    client._errorHandler = async (err: Error) => {
        const msg = String(err?.message || "");
        if (msg.includes("TIMEOUT")) {
            return;
        }
        console.error("GramJS client xatosi:", msg || err);
    };

    return client;
}

async function safeConnect(client: TelegramClient): Promise<void> {
    await client.connect();
}

async function safeDisconnect(client: TelegramClient): Promise<void> {
    try {
        await client.disconnect();
    } catch {
        // ignore
    }
    try {
        const anyClient = client as unknown as { destroy?: () => Promise<void> | void };
        if (typeof anyClient.destroy === "function") {
            await anyClient.destroy();
        }
    } catch {
        // ignore
    }
}

export async function getAccountDialogs(params: {
    apiId: number;
    apiHash: string;
    sessionString: string;
}) {
    const client = makeTgClient(params.apiId, params.apiHash, params.sessionString, {
        noUpdates: true,
    });
    await safeConnect(client);

    try {
        const rawDialogs = await Promise.race([
            client.getDialogs({ limit: 100 }),
            new Promise<never>((_, reject) =>
                setTimeout(() => reject(new Error("getDialogs vaqti tugadi (TIMEOUT)")), 15000)
            ),
        ]);

        const channels: Array<{ id: string; title: string; username?: string }> = [];
        const groups: Array<{ id: string; title: string; username?: string }> = [];
        const users: Array<{ id: string; name: string; username?: string }> = [];
        const dialogs: NormalizedDialog[] = [];

        for (const d of rawDialogs) {
            try {
                const entity: any = d.entity;
                const id = String(d.id ?? "");
                if (!id) continue;

                const username = entity?.username ? String(entity.username) : null;

                if (d.isChannel) {
                    if (entity?.broadcast) {
                        const title = d.title || entity?.title || "Nomsiz kanal";
                        channels.push({ id, title, username: username || undefined });
                        dialogs.push({ id, title, username, type: "channel" });
                    } else {
                        const title = d.title || entity?.title || "Nomsiz superguruh";
                        groups.push({ id, title, username: username || undefined });
                        dialogs.push({ id, title, username, type: "supergroup" });
                    }
                } else if (d.isGroup) {
                    const title = d.title || entity?.title || "Nomsiz guruh";
                    groups.push({ id, title, username: username || undefined });
                    dialogs.push({ id, title, username, type: "group" });
                } else if (d.isUser && !entity?.bot) {
                    const name =
                        [entity?.firstName, entity?.lastName].filter(Boolean).join(" ").trim() ||
                        entity?.username ||
                        "Noma'lum";
                    users.push({ id, name, username: username || undefined });
                    dialogs.push({ id, title: name, username, type: "user" });
                }
            } catch {
                // Bitta dialogda xato bo'lsa, qolganlarini baribir o'qish davom etadi
            }
        }

        return {
            dialogs,
            channels,
            groups,
            users,
        };
    } finally {
        await safeDisconnect(client);
    }
}

async function sendToSingleTarget(
    client: TelegramClient,
    targetId: string,
    message: string,
    files: string[]
): Promise<void> {
    const peer = /^-?\d+$/.test(targetId) ? targetId : targetId;
    const text = String(message ?? "");

    if (files.length > 1) {
        await client.sendMessage(peer, {
            message: text,
            file: files,
            forceDocument: false,
        });
    } else if (files.length === 1) {
        await client.sendMessage(peer, {
            message: text,
            file: files[0],
            forceDocument: false,
        });
    } else {
        await client.sendMessage(peer, {
            message: text,
        });
    }
}

async function executeTaskOnce(taskId: string): Promise<void> {
    const task = await Task.findById(taskId);
    if (!task || !task.isActive) return;

    const owner = await User.findById(task.userId);
    const apiId = Number(owner?.tgApiId || 0);
    const apiHash = String(owner?.tgApiHash || "").trim();
    const sessionString = String(owner?.tgSession || "").trim();

    if (!apiId || !apiHash || !sessionString) {
        console.warn(`Task ${taskId}: Telegram sessiya ulanmagan`);
        return;
    }

    const targetsToSend = extractTaskTargets(task);
    if (targetsToSend.length === 0) {
        console.warn(`Task ${taskId}: yuborish uchun manzil topilmadi`);
        return;
    }

    const client = makeTgClient(apiId, apiHash, sessionString, {
        noUpdates: true,
    });

    try {
        await safeConnect(client);
        const files = resolveLocalMediaPaths(task);

        for (let i = 0; i < targetsToSend.length; i++) {
            const targetId = targetsToSend[i];
            try {
                await sendToSingleTarget(client, targetId, task.message, files);
            } catch (err: any) {
                if (err?.seconds) {
                    const waitMs = (Number(err.seconds) + 5) * 1000;
                    console.warn(`FloodWait (${err.seconds}s) task ${taskId} uchun`);
                    stopTaskRunner(taskId);
                    setTimeout(() => {
                        startTaskRunner(task);
                    }, waitMs);
                    return;
                }
                console.error(`Task ${taskId} (${targetId}) yuborish xatosi:`, err?.message || err);
            }

            if (i < targetsToSend.length - 1) {
                await sleep(700);
            }
        }

        await Task.findByIdAndUpdate(taskId, { lastSentAt: new Date() });
    } catch (err: any) {
        if (err?.seconds) {
            const waitMs = (Number(err.seconds) + 5) * 1000;
            console.warn(`FloodWait (${err.seconds}s) task ${taskId} uchun`);
            stopTaskRunner(taskId);
            setTimeout(() => {
                startTaskRunner(task);
            }, waitMs);
        } else {
            console.error(`Task ${taskId} xatosi:`, err?.message || err);
        }
    } finally {
        await safeDisconnect(client);
    }
}

export function startTaskRunner(task: ITask): void {
    const id = String(task._id);
    stopTaskRunner(id);

    if (!task.isActive) return;
    const delayMs = Math.max(task.intervalSec || 180, 60) * 1000;

    void executeTaskOnce(id);
    const timer = setInterval(() => {
        void executeTaskOnce(id);
    }, delayMs);

    activeTimers.set(id, timer);
}

export function stopTaskRunner(taskId: string): void {
    const existing = activeTimers.get(taskId);
    if (existing) {
        clearInterval(existing);
        activeTimers.delete(taskId);
    }
}

export async function restoreActiveTasks(): Promise<void> {
    const tasks = await Task.find({ isActive: true });
    for (const t of tasks) {
        startTaskRunner(t);
    }
    console.log(`${tasks.length} ta faol vazifa qayta ishga tushirildi`);
}