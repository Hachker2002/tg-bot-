import { Router } from "express";
import path from "path";
import { requireAuth, AuthRequest } from "../middleware/auth";
import { uploadImage } from "../config/upload";
import { Task } from "../models/Task";
import { startTaskRunner, stopTaskRunner } from "../services/runner";

const router = Router();
router.use(requireAuth);

router.get("/", async (req: AuthRequest, res) => {
    const tasks = await Task.find({ userId: req.user!.id }).sort({ createdAt: -1 });
    res.json({ tasks });
});

router.post(
    "/",
    uploadImage.array("images", 10),
    async (req: AuthRequest, res) => {
        try {
            const { title, groupId, message, altMessage, intervalSec, targets } = req.body;
            if (!groupId || !message) {
                res.status(400).json({ error: "groupId va message majburiy" });
                return;
            }

            const isPro = req.user!.plan === "pro" || req.user!.plan === "ultra";
            const activeCount = await Task.countDocuments({
                userId: req.user!.id,
                isActive: true,
            });

            if (!isPro && activeCount >= 1) {
                res.status(403).json({
                    error: "FREE tarifda faqat 1 ta faol vazifa ishlaydi. PRO tarifga o'ting.",
                });
                return;
            }

            const minInterval = isPro ? 60 : 180;
            const safeInterval = Math.max(Number(intervalSec) || minInterval, minInterval);

            const files = Array.isArray(req.files)
                ? (req.files as Express.Multer.File[])
                : [];
            const imagePaths = files.map((f) => path.join("uploads", f.filename));

            let parsedTargets: any[] = [];
            if (targets) {
                try {
                    const raw = typeof targets === "string" ? JSON.parse(targets) : targets;
                    if (Array.isArray(raw)) {
                        parsedTargets = raw;
                    }
                } catch {
                    parsedTargets = [];
                }
            }

            const task = await Task.create({
                userId: req.user!.id,
                ...(title ? { title: String(title) } : {}),
                groupId: String(groupId),
                message: String(message),
                altMessage: String(altMessage || ""),
                imagePath: imagePaths[0] || null,
                images: imagePaths,
                ...(parsedTargets.length > 0 ? { targets: parsedTargets } : {}),
                intervalSec: safeInterval,
                isActive: true,
            });

            startTaskRunner(task);
            res.status(201).json({ task });
        } catch (err: any) {
            res.status(500).json({ error: err.message });
        }
    }
);

router.post("/:id/stop", async (req: AuthRequest, res) => {
    const task = await Task.findOneAndUpdate(
        { _id: req.params.id, userId: req.user!.id },
        { isActive: false },
        { new: true }
    );
    if (!task) {
        res.status(404).json({ error: "Vazifa topilmadi" });
        return;
    }
    stopTaskRunner(String(task._id));
    res.json({ ok: true, task });
});

router.delete("/:id", async (req: AuthRequest, res) => {
    try {
        const deleted = await Task.findOneAndDelete({
            _id: req.params.id,
            userId: req.user!.id,
        });
        if (!deleted) {
            res.status(404).json({ error: "Vazifa topilmadi" });
            return;
        }
        stopTaskRunner(String(deleted._id));
        res.json({ ok: true, id: req.params.id });
    } catch (err: any) {
        res.status(500).json({ error: err.message });
    }
});

export default router;