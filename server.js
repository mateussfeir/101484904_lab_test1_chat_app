const express = require("express");
const mongoose = require("mongoose");
const http = require("http");
const { Server } = require("socket.io");
const cors = require("cors");

const authRoutes = require("./routes/auth");
const GroupMessage = require("./models/GroupMessage");
const PrivateMessage = require("./models/PrivateMessage");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(cors());
app.use(express.json());
app.use(express.static("view"));
app.use("/api", authRoutes);

mongoose.connect("mongodb://127.0.0.1:27017/chatApp")
    .then(() => console.log("MongoDB Connected"))
    .catch(err => console.log(err));

const onlineUsers = new Map(); // username -> Set<socketId>
const socketToUser = new Map(); // socketId -> username

function cleanValue(value) {
    return String(value || "").trim();
}

function emitOnlineUsers() {
    io.emit("onlineUsers", Array.from(onlineUsers.keys()).sort());
}

function registerSocketUser(username, socketId) {
    if (!onlineUsers.has(username)) {
        onlineUsers.set(username, new Set());
    }
    onlineUsers.get(username).add(socketId);
    socketToUser.set(socketId, username);
    emitOnlineUsers();
}

function unregisterSocketUser(socketId) {
    const username = socketToUser.get(socketId);
    if (!username) return;

    const socketIds = onlineUsers.get(username);
    if (socketIds) {
        socketIds.delete(socketId);
        if (socketIds.size === 0) {
            onlineUsers.delete(username);
        }
    }

    socketToUser.delete(socketId);
    emitOnlineUsers();
}

function emitToUser(username, eventName, payload) {
    const socketIds = onlineUsers.get(username);
    if (!socketIds) return;

    socketIds.forEach((socketId) => {
        io.to(socketId).emit(eventName, payload);
    });
}

io.on("connection", (socket) => {
    console.log("User connected:", socket.id);

    socket.on("registerUser", (rawUsername) => {
        const username = cleanValue(rawUsername);
        if (!username) return;
        registerSocketUser(username, socket.id);
    });

    socket.on("joinRoom", async (room) => {
        try {
            if (typeof room !== "string" || !room.trim()) return;
            const cleanRoom = room.trim();

            socket.join(cleanRoom);

            const recentMessages = await GroupMessage.find({ room: cleanRoom })
                .sort({ date_sent: -1, _id: -1 })
                .limit(50)
                .lean();

            const previousMessages = recentMessages.reverse().map((msg) => ({
                id: String(msg._id),
                username: msg.from_user,
                room: msg.room,
                message: msg.message,
                date_sent: msg.date_sent || null
            }));

            socket.emit("previousMessages", previousMessages);
        } catch (err) {
            console.error("joinRoom error:", err);
            socket.emit("previousMessages", []);
        }
    });

    socket.on("leaveRoom", (room) => {
        const cleanRoom = cleanValue(room);
        if (!cleanRoom) return;
        socket.leave(cleanRoom);
    });

    socket.on("sendMessage", async (data) => {
        try {
            const { room, username, message } = data || {};
            if (!room || !username || !message) return;

            const cleanRoom = String(room).trim();
            const cleanUsername = String(username).trim();
            const cleanMessage = String(message).trim();
            if (!cleanRoom || !cleanUsername || !cleanMessage) return;

            const newMessage = new GroupMessage({
                from_user: cleanUsername,
                room: cleanRoom,
                message: cleanMessage,
                date_sent: new Date()
            });

            await newMessage.save();

            io.to(cleanRoom).emit("receiveMessage", {
                id: String(newMessage._id),
                username: cleanUsername,
                room: cleanRoom,
                message: cleanMessage,
                date_sent: newMessage.date_sent
            });
        } catch (err) {
            console.error("sendMessage error:", err);
        }
    });

    socket.on("typing", (data) => {
        const room = String(data?.room || "").trim();
        const username = String(data?.username || "").trim();
        if (!room || !username) return;

        socket.to(room).emit("userTyping", { room, username });
    });

    socket.on("privateMessage", async (data) => {
        try {
            const fromUser = cleanValue(data?.from_user) || cleanValue(socketToUser.get(socket.id));
            const toUser = cleanValue(data?.to_user);
            const message = cleanValue(data?.message);
            if (!fromUser || !toUser || !message) return;

            const newPrivateMessage = new PrivateMessage({
                from_user: fromUser,
                to_user: toUser,
                message,
                date_sent: new Date()
            });

            await newPrivateMessage.save();

            const payload = {
                id: String(newPrivateMessage._id),
                from_user: fromUser,
                to_user: toUser,
                message,
                date_sent: newPrivateMessage.date_sent
            };

            emitToUser(fromUser, "privateMessage", payload);
            if (toUser !== fromUser) {
                emitToUser(toUser, "privateMessage", payload);
            }
        } catch (err) {
            console.error("privateMessage error:", err);
        }
    });

    socket.on("getPrivateHistory", async (data) => {
        try {
            const currentUser = cleanValue(socketToUser.get(socket.id)) || cleanValue(data?.username);
            const otherUser = cleanValue(data?.with_user);
            if (!currentUser || !otherUser) return;

            const recentMessages = await PrivateMessage.find({
                $or: [
                    { from_user: currentUser, to_user: otherUser },
                    { from_user: otherUser, to_user: currentUser }
                ]
            })
                .sort({ date_sent: -1, _id: -1 })
                .limit(50)
                .lean();

            const messages = recentMessages.reverse().map((msg) => ({
                id: String(msg._id),
                from_user: msg.from_user,
                to_user: msg.to_user,
                message: msg.message,
                date_sent: msg.date_sent || null
            }));

            socket.emit("privateHistory", {
                with_user: otherUser,
                messages
            });
        } catch (err) {
            console.error("getPrivateHistory error:", err);
            socket.emit("privateHistory", { with_user: cleanValue(data?.with_user), messages: [] });
        }
    });

    socket.on("disconnect", () => {
        console.log("User disconnected");
        unregisterSocketUser(socket.id);
    });
});

server.listen(3000, () => {
    console.log("Server running on port 3000");
});
