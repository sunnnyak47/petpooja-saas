/**
 * @fileoverview Simulation/not-live labelling + gating.
 *
 * Aggregator, ONDC and e-invoice integrations are not live with real
 * partners yet. Simulation endpoints must (a) label every response
 * { simulation: true, not_live: true } so no UI/user can mistake them for
 * real orders/IRNs, and (b) be gated OFF in production unless explicitly
 * enabled with ALLOW_SIMULATION_ENDPOINTS=true.
 * @module utils/simulation
 */

const { AppError } = require('./errors');

/** @returns {boolean} Whether simulation endpoints may run here. */
function simulationAllowed() {
  return process.env.NODE_ENV !== 'production'
    || process.env.ALLOW_SIMULATION_ENDPOINTS === 'true';
}

/** Throws 503 when simulation is gated off (production default). */
function assertSimulationAllowed(feature) {
  if (!simulationAllowed()) {
    throw new AppError(
      `${feature} is a simulation and is disabled in production (not live)`,
      503
    );
  }
}

/** Labels a simulation result so it can never pass as a live result. */
function labelSimulation(result) {
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    return { ...result, simulation: true, not_live: true };
  }
  return { result, simulation: true, not_live: true };
}

module.exports = { simulationAllowed, assertSimulationAllowed, labelSimulation };
