import { PrismaClient } from "@prisma/client";

let client: PrismaClient | null = null;

function getClient(): PrismaClient {
    if (!client) {
        client = new PrismaClient();
    }
    return client;
}

const prisma: PrismaClient = new Proxy({} as PrismaClient, {
    get(_target, prop, receiver) {
        const instance = getClient();
        const value = Reflect.get(instance, prop, receiver);
        return typeof value === "function" ? value.bind(instance) : value;
    },
});

export default prisma;
