import * as files from "./store.js";
import * as gw from "./gateway.js";

function chooseBackend(opts) {
  const forceFiles = Boolean(opts.root) || opts.files;
  const forceGw = Boolean(opts.gateway);
  if (forceGw && forceFiles) {
    throw new files.StoreError("Use --dir/--files or --gateway, not both.");
  }
  if (forceGw) return "gateway";
  if (forceFiles) {
    if (opts.requiresGateway) {
      throw new files.StoreError("This command requires the live gateway (cannot use --files/--dir).");
    }
    return "files";
  }
  if (opts.requiresGateway || gw.hasGatewayAuth()) return "gateway";
  return "files";
}

export async function openBackend(opts) {
  const kind = chooseBackend(opts);
  if (kind === "gateway") {
    const session = await gw.connectGateway();
    return {
      kind,
      session,
      list: (options) => gw.listAgents(session, { fallbackToBackend: true, ...options }),
      resolve: (ref, options) => gw.resolveRef(session, ref, options),
      createAgent: (input) => gw.createAgent(session, input),
      updateAgent: (ref, patch) => gw.updateAgent(session, ref, patch),
      deleteAgent: (ref) => gw.deleteAgent(session, ref),
      createGroup: (input) => gw.createGroup(session, input),
      setGroupMembers: (group, members) => gw.setGroupMembers(session, group, members),
      addGroupMember: (group, bot) => gw.addGroupMember(session, group, bot),
      removeGroupMember: (group, bot) => gw.removeGroupMember(session, group, bot),
      send: (ref, prompt, extra) => gw.sendPrompt(session, ref, prompt, extra),
      transcript: (ref, limit, options) => gw.getTranscriptTail(session, ref, limit, options),
      thread: (ref, rootId, options) => gw.getThread(session, ref, rootId, options),
      wait: (ref, options) => gw.waitForReply(session, ref, options),
      exportTranscript: (ref, options) => gw.exportTranscript(session, ref, options),
      search: (query, options) => gw.searchTranscripts(session, query, options),
      interrupt: (ref, options) => gw.interruptAgentRun(session, ref, options),
      fresh: (ref, options) => gw.startFreshConversation(session, ref, options),
      rollback: (ref, options) => gw.rollBackConversation(session, ref, options),
      skills: () => gw.listSkills(session),
      addSkill: (markdown) => gw.addSkill(session, markdown),
      removeSkill: (skillRef) => gw.removeSkill(session, skillRef),
    };
  }
  const root = files.resolveAgentsRoot(opts.root);
  return {
    kind,
    root,
    list: async () => files.listRecords(root),
    resolve: async (ref) => files.resolveRef(root, ref),
    createAgent: async (input) => files.createAgent(root, input),
    updateAgent: async (ref, patch) => files.updateAgent(root, ref, patch),
    deleteAgent: async (ref) => files.deleteAgent(root, ref),
    createGroup: async (input) => files.createGroup(root, input),
    setGroupMembers: async (group, members) => files.setGroupMembers(root, group, members),
    addGroupMember: async (group, bot) => files.addGroupMember(root, group, bot),
    removeGroupMember: async (group, bot) => files.removeGroupMember(root, group, bot),
    send: async () => { throw new files.StoreError("send requires the live gateway"); },
    transcript: async () => { throw new files.StoreError("thread requires the live gateway"); },
    thread: async () => { throw new files.StoreError("thread requires the live gateway"); },
    wait: async () => { throw new files.StoreError("wait requires the live gateway"); },
    exportTranscript: async () => { throw new files.StoreError("export requires the live gateway"); },
    search: async () => { throw new files.StoreError("search requires the live gateway"); },
    interrupt: async () => { throw new files.StoreError("interrupt requires the live gateway"); },
    fresh: async () => { throw new files.StoreError("fresh requires the live gateway"); },
    rollback: async () => { throw new files.StoreError("rollback requires the live gateway"); },
    skills: async () => { throw new files.StoreError("skills requires the live gateway"); },
    addSkill: async () => { throw new files.StoreError("skills requires the live gateway"); },
    removeSkill: async () => { throw new files.StoreError("skills requires the live gateway"); },
  };
}
