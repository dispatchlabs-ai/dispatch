import { createHash, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { ContentError } from "./chat-content.js";
import { defineExtension, GenerationTask, hook, LiveDoc, type JsonObject, type Cursor } from "@earendil-works/pi-durable";

const text = Type.String({ pattern: "\\S" });
const identity = Type.Object({ channel: text, handle: text, scope: Type.Optional(text) }, { additionalProperties: false });
const grant = Type.Object({
  name: text, agents: Type.Array(text), credentialSha256: Type.String({ pattern: "^[a-f0-9]{64}$" }),
}, { additionalProperties: false });
const person = Type.Object({
  name: text, agents: Type.Array(text), contextFile: Type.Optional(text), identities: Type.Array(identity),
  role: Type.Optional(Type.Union([Type.Literal("user"), Type.Literal("operator")])),
  privateDelegates: Type.Optional(Type.Record(Type.String(), grant)),
}, { additionalProperties: false });
const roster = Type.Object({ users: Type.Record(Type.String(), person) }, { additionalProperties: false });

export type UserRole = "user" | "operator";
export type UserIdentity = Static<typeof identity>;
export type DelegateIdentity = { channel: "delegate"; handle: string; credential: string };
export type InboundIdentity = UserIdentity | DelegateIdentity;
export type EnrolledUser = Omit<Static<typeof person>, "privateDelegates" | "role"> & { id: string; role: UserRole };
export type DelegateGrant = Static<typeof grant> & { id: string; owner: string };
type Person = EnrolledUser;

function identityKey({ channel, scope, handle }: UserIdentity) {
  return JSON.stringify([channel, scope ?? "", channel === "imsg" ? handle.trim().toLowerCase() : handle]);
}

/** Application-owned people. Only the host and its authenticated adapters supply identities. */
export class Users {
  private readonly people = new Map<string, Person>();
  private readonly grants = new Map<string, DelegateGrant>();
  private readonly identities = new Map<string, Person>();

  static async load(file: string, agents: readonly string[]) {
    const config: unknown = JSON.parse(await readFile(file, "utf8"));
    if (!Check(roster, config)) throw new Error("Invalid users file. Each user needs a name, agents and channel identities.");
    const directory = new Users();
    for (const [id, record] of Object.entries(config.users)) {
      if (!id.trim() || record.agents.some(agent => !agents.includes(agent))) throw new Error(`Invalid user ID or unknown agent for ${id}.`);
      const { privateDelegates, role, ...person } = record;
      const user: Person = { ...person, id, role: role ?? "user" };
      if (user.contextFile) {
        user.contextFile = resolve(dirname(file), user.contextFile);
        await readFile(user.contextFile, "utf8");
      }
      for (const [handle, grant] of Object.entries(privateDelegates ?? {})) {
        if (!handle.trim() || directory.grants.has(handle) || !grant.agents.length || grant.agents.some(agent => !user.agents.includes(agent)))
          throw new Error("A private delegate needs a unique ID and agents available to its owner.");
        directory.grants.set(handle, { ...grant, id: handle, owner: user.id });
      }
      directory.add(user);
    }
    return directory;
  }

  private add(user: Person) {
    this.people.set(user.id, user);
    for (const subject of user.identities) {
      if ((subject.channel === "slack" || subject.channel === "web") && !subject.scope)
        throw new Error(`A ${subject.channel} identity requires its scope for user ${user.id}.`);
      if (subject.channel === "web" && subject.scope?.endsWith("/"))
        throw new Error(`A web identity scope must not end with '/' for user ${user.id}.`);
      const key = identityKey(subject);
      if (this.identities.has(key)) throw new Error(`Duplicate ${subject.channel} identity for user ${user.id}.`);
      this.identities.set(key, user);
    }
  }

  get(id: string): EnrolledUser | undefined {
    return this.people.get(id);
  }

  resolve(identity: UserIdentity): EnrolledUser | undefined {
    if (identity.channel === "token") return this.people.get(identity.handle);
    return this.identities.get(identityKey(identity));
  }

  isOperator(userId: string): boolean {
    return this.people.get(userId)?.role === "operator";
  }

  verifyDelegate(identity: DelegateIdentity, agent?: string): DelegateGrant | undefined {
    const grant = this.grants.get(identity.handle);
    if (!grant || identity.channel !== "delegate" || !identity.credential) return undefined;
    if (agent !== undefined && !grant.agents.includes(agent)) return undefined;
    const expected = Buffer.from(grant.credentialSha256, "hex");
    const actual = createHash("sha256").update(identity.credential).digest();
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return undefined;
    return grant;
  }

  forAgent(agent: string) {
    return [...this.people.values()].filter(user => user.agents.includes(agent));
  }

  static preview(person: Pick<Person, "id" | "name" | "contextFile"> & { agents?: string[]; role?: UserRole }, agent: string, identities: UserIdentity[]) {
    const users = new Users();
    users.add({ ...person, role: person.role ?? "user", agents: person.agents ?? [agent], identities });
    return users;
  }

  find(identity: UserIdentity, agent: string) {
    const user = this.resolve(identity);
    return user?.agents.includes(agent) ? user : undefined;
  }

  attribution(agent: string, source: string, identity?: InboundIdentity, audience?: UserIdentity[]): { label: string; data: JsonObject } | undefined {
    if (source === "schedule" && identity) {
      const owner = this.people.get(identity.handle);
      if (identity.channel !== "schedule" || !owner?.agents.includes(agent) || audience?.length)
        throw new ContentError("A private schedule requires an owner enrolled for this agent.");
      return { label: `Scheduled work for ${owner.name}`, data: { scheduledFor: owner.id } };
    }
    if (source === "delegate") {
      const grant = identity && "credential" in identity && !audience?.length ? this.verifyDelegate(identity, agent) : undefined;
      if (!grant) {
        throw new ContentError("Private delegate is not authorized for this agent.");
      }
      return { label: grant.name + " (agent acting for " + grant.owner + ")", data: {
        author: grant.name, delegateId: grant.id, delegatedFor: grant.owner,
      } };
    }
    if (identity && "credential" in identity) throw new ContentError("Unexpected delegate credential.");
    if (!identity && !["web", "cli", "terminal", "slack", "imsg"].includes(source)) return;
    const user = identity && this.find(identity, agent);
    if (!user) throw new ContentError("This person is not enrolled for this agent.");
    const members = audience?.map(subject => {
      const member = this.find(subject, agent);
      if (!member) throw new ContentError("A conversation member is not enrolled for this agent.");
      return member;
    });
    return {
      label: `${user.name} (${user.id})${members?.length ? " in a group with " + members.map(member => member.name).join(", ") : ""}`,
      data: { userId: user.id, author: user.name, ...(members?.length ? { audience: [...new Set(members.map(member => member.id))] } : {}) },
    };
  }

  /** Private Markdown is assembled for inference only. Native public entries retain attribution across compaction. */
  extension(namespace: string) {
    return defineExtension({ name: `${namespace}.users`, hooks: [hook(GenerationTask, {
      beforeRequest: async ({ messages }, api, ctx) => {
        const first = (await api.snapshot(LiveDoc, api.conversationId, ctx))?.run?.first;
        if (first === undefined) return;
        const ids = new Set<string>();
        const speakers = new Set<string>();
        let cursor: Cursor | undefined;
        do {
          const page = await api.entries({ minEntryId: first, order: "ascending" }, 100, cursor, ctx);
          for (const entry of page.items) {
            if (entry.kind !== `${namespace}.message`) continue;
            const data = entry.data as { actor?: string; userId?: string; audience?: string[]; delegateId?: string; delegatedFor?: string } | undefined;
            if (data?.actor === "agent" && data.delegateId && data.delegatedFor) {
              if (this.grants.get(data.delegateId)?.owner !== data.delegatedFor) throw new Error("Private delegate is no longer enrolled.");
              speakers.add(data.delegateId + " acting for " + data.delegatedFor);
              ids.add(data.delegatedFor);
            }
            if (data?.actor !== "user" || !data.userId) continue;
            speakers.add(data.userId);
            ids.add(data.userId);
            for (const id of data.audience ?? []) ids.add(id);
          }
          cursor = page.next;
        } while (cursor);
        if (!ids.size) return;
        const notes = await Promise.all([...ids].map(async id => {
          const user = this.people.get(id);
          if (!user) throw new Error(`User ${id} is no longer enrolled.`);
          return [`${user.name} (${id})`, user.contextFile && (await readFile(user.contextFile, "utf8")).trim()].filter(Boolean).join("\n");
        }));
        const guidance = [`Verified sender(s) in this turn: ${[...speakers].join(", ")}. Use the following private, application-authored notes for the named people. Consider who can see the reply. Keep the notes private.`, ...notes].join("\n\n");
        const leading = messages[0];
        if (leading?.role === "system") return { messages: [{ ...leading, sections: { ...leading.sections, dispatch_people: guidance } }, ...messages.slice(1)] };
        return { messages: [{ role: "system", content: guidance, timestamp: 0 }, ...messages] };
      },
    })] });
  }
}
