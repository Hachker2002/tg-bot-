import { Router } from "express";
import { User } from "../models/User";
import { requireAuth, requireAdmin } from "../middleware/auth";

const router = Router();
router.use(requireAuth, requireAdmin);

router.get("/users", async (_req, res) => {
    const users = await User.find()
        .select("-passwordHash -tgSession")
        .sort({ createdAt: -1 });
    res.json({ users });
});

router.patch("/users/:id/plan", async (req, res) => {
    const days = Math.max(Number(req.body.days) || 30, 1);
    const rawPlan = String(req.body.plan || "").trim().toLowerCase();

    if (!["free", "pro", "ultra"].includes(rawPlan)) {
        res.status(400).json({ error: "Noto'g'ri tarif (free, pro yoki ultra bo'lishi kerak)" });
        return;
    }

    const plan = rawPlan as "free" | "pro" | "ultra";
    const planExpiresAt =
        plan === "free" ? null : new Date(Date.now() + days * 24 * 60 * 60 * 1000);

    const user = await User.findByIdAndUpdate(
        req.params.id,
        { plan, planExpiresAt },
        { returnDocument: "after" }
    ).select("-passwordHash -tgSession");

    if (!user) {
        res.status(404).json({ error: "Foydalanuvchi topilmadi" });
        return;
    }

    const planLabel = plan.toUpperCase();
    res.json({
        message:
            plan === "free"
                ? "Tarif FREE holatiga o'tkazildi"
                : `${planLabel} tarif ${days} kunga faollashtirildi`,
        user,
    });
});

export default router;