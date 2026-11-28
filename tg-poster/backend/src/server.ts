import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import path from "path";
import { connectDB } from "./config/db";
import { User } from "./models/User";
import authRoutes from "./routes/auth";
import adminRoutes from "./routes/admin";
import telegramRoutes from "./routes/telegram";
import taskRoutes from "./routes/tasks";
import { browseBroadcastTargetsRoute } from "./routes/broadcastRoute";
import { restoreActiveTasks } from "./services/runner";

dotenv.config();

async function ensureDefaultAdmin() {
    const adminEmail = process.env.ADMIN_EMAIL?.trim().toLowerCase();
    if (!adminEmail) return;

    await User.updateOne(
        { email: adminEmail },
        { $set: { role: "admin" } }
    );
}

const app = express();
app.use(cors());
app.use(express.json());
app.use("/uploads", express.static(path.join(process.cwd(), "uploads")));

app.use("/api/auth", authRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api/telegram", telegramRoutes);
app.use("/api/tasks", taskRoutes);
app.post("/api/broadcast/browse", browseBroadcastTargetsRoute);

const port = Number(process.env.PORT) || 4000;

connectDB()
    .then(async () => {
        await ensureDefaultAdmin();
        await restoreActiveTasks();
        app.listen(port, () => {
            console.log(`Backend http://localhost:${port} da ishga tushdi`);
        });
    })
    .catch((err) => {
        console.error("Serverni ishga tushirishda xato:", err);
    });