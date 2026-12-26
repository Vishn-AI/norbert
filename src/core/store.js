import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

export class JsonStore {
  constructor(directory) {
    this.directory = directory;
    this.file = join(directory, "state.json");
    this.lock = Promise.resolve();
  }

  async init() {
    await mkdir(this.directory, { recursive: true });
    try { await readFile(this.file, "utf8"); }
    catch (error) {
      if (error.code !== "ENOENT") throw error;
      await this.#write({ responsibilities: [], assets: [], approvals: [], receivablesAssessments: [], receivablesPlans: [], orderExceptionReviews: [], orderExceptionCases: [] });
    }
  }

  async #read() {
    try { return JSON.parse(await readFile(this.file, "utf8")); }
    catch (error) {
      if (error.code === "ENOENT") return { responsibilities: [], assets: [], approvals: [] };
      throw error;
    }
  }

  async #write(state) {
    const temporary = this.file + "." + randomUUID() + ".tmp";
    await writeFile(temporary, JSON.stringify(state, null, 2), { mode: 0o600 });
    await rename(temporary, this.file);
  }

  async transaction(mutator) {
    const run = this.lock.then(async () => {
      const state = await this.#read();
      const result = await mutator(state);
      await this.#write(state);
      return result;
    });
    this.lock = run.catch(() => {});
    return run;
  }

  async listResponsibilities() {
    const state = await this.#read();
    return state.responsibilities;
  }

  async getResponsibility(id) {
    const state = await this.#read();
    return state.responsibilities.find(item => item.id === id) ?? null;
  }

  async createResponsibility(responsibility) {
    return this.transaction(state => {
      state.responsibilities.unshift(responsibility);
      return responsibility;
    });
  }

  async updateResponsibility(responsibility) {
    return this.transaction(state => {
      const index = state.responsibilities.findIndex(item => item.id === responsibility.id);
      if (index < 0) throw new Error("Responsibility not found.");
      state.responsibilities[index] = responsibility;
      return responsibility;
    });
  }

  async addAsset(asset) {
    return this.transaction(state => {
      state.assets.unshift(asset);
      return asset;
    });
  }

  async listAssets() {
    return (await this.#read()).assets;
  }

  async addApproval(approval) {
    return this.transaction(state => {
      state.approvals.unshift(approval);
      return approval;
    });
  }

  async listApprovals() {
    return (await this.#read()).approvals;
  }

  async addReceivablesAssessment(assessment) {
    return this.transaction(state => {
      state.receivablesAssessments ??= [];
      state.receivablesAssessments.unshift(assessment);
      return assessment;
    });
  }

  async listReceivablesAssessments() {
    const state = await this.#read();
    return state.receivablesAssessments ?? [];
  }

  async addReceivablesPlan(plan) {
    return this.transaction(state => {
      state.receivablesPlans ??= [];
      state.receivablesPlans.unshift(plan);
      return plan;
    });
  }

  async listReceivablesPlans() {
    const state = await this.#read();
    return state.receivablesPlans ?? [];
  }

  async createOrderExceptionReview(review, cases) {
    if (!review || typeof review !== "object" || !Array.isArray(cases)) {
      throw new Error("Review and case records are required.");
    }
    return this.transaction(state => {
      state.orderExceptionReviews ??= [];
      state.orderExceptionCases ??= [];
      state.orderExceptionReviews.unshift(review);
      state.orderExceptionReviews = state.orderExceptionReviews.slice(0, 200);
      state.orderExceptionCases.unshift(...cases.slice(0, 1000));
      state.orderExceptionCases = state.orderExceptionCases.slice(0, 1000);
      return { review, savedCases: Math.min(cases.length, 1000) };
    });
  }

  async listOrderExceptionReviews(limit = 20) {
    const state = await this.#read();
    return (state.orderExceptionReviews ?? []).slice(0, Math.max(1, Math.min(100, Number(limit) || 20)));
  }

  async listOrderExceptionCases(limit = 100) {
    const state = await this.#read();
    return (state.orderExceptionCases ?? []).slice(0, Math.max(1, Math.min(500, Number(limit) || 100)));
  }

  async getOrderExceptionCase(id) {
    const state = await this.#read();
    return (state.orderExceptionCases ?? []).find(item => item.case_id === id) ?? null;
  }

  async updateOrderExceptionCase(id, expectedVersion, updatedCase) {
    return this.transaction(state => {
      state.orderExceptionCases ??= [];
      const index = state.orderExceptionCases.findIndex(item => item.case_id === id);
      if (index < 0) return { notFound: true };
      const current = state.orderExceptionCases[index];
      if (current.version !== expectedVersion) {
        return { conflict: true, currentVersion: current.version };
      }
      state.orderExceptionCases[index] = updatedCase;
      return { case: updatedCase };
    });
  }
}
