/**
 * @fileoverview Rostering API routes — shift scheduling, availability, certifications
 */
const express = require('express');
const router = express.Router();
const svc = require('./rostering.service');
const { authenticate } = require('../../middleware/auth.middleware');
const { hasPermission, enforceOutletScope } = require('../../middleware/rbac.middleware');
const { validate } = require('../../middleware/validate.middleware');
const {
  createRosterSchema,
  updateRosterSchema,
  publishRosterSchema,
  addAssignmentSchema,
  updateAssignmentSchema,
  setAvailabilitySchema,
  addCertificationSchema,
  updateCertificationSchema,
} = require('./rostering.validation');
const { sendSuccess } = require('../../utils/response');

// ── Rosters ──────────────────────────────────────────────────────────────
router.post('/', authenticate, enforceOutletScope, validate(createRosterSchema), async (req, res, next) => {
  try {
    const outletId = req.body.outlet_id || req.user.outlet_id;
    const result = await svc.createRoster(outletId, req.body, req.user.id);
    sendSuccess(res, result, 'Roster created');
  } catch (e) { next(e); }
});

router.get('/', authenticate, enforceOutletScope, async (req, res, next) => {
  try {
    const outletId = req.query.outlet_id || req.user.outlet_id;
    const result = await svc.listRosters(outletId, req.query);
    sendSuccess(res, result, 'Rosters retrieved');
  } catch (e) { next(e); }
});

// UUID guard so non-UUID path segments (e.g. /certifications) fall through
// to a more specific route below instead of being treated as a roster id.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

router.get('/:id([0-9a-f-]{36})', authenticate, enforceOutletScope, async (req, res, next) => {
  try {
    if (!UUID_RE.test(req.params.id)) return next();
    const outletId = req.query.outlet_id || req.user.outlet_id;
    const result = await svc.getRosterById(req.params.id, outletId);
    sendSuccess(res, result, 'Roster retrieved');
  } catch (e) { next(e); }
});

router.patch('/:id([0-9a-f-]{36})', authenticate, enforceOutletScope, validate(updateRosterSchema), async (req, res, next) => {
  try {
    if (!UUID_RE.test(req.params.id)) return next();
    const outletId = req.body.outlet_id || req.user.outlet_id;
    const result = await svc.updateRoster(req.params.id, outletId, req.body);
    sendSuccess(res, result, 'Roster updated');
  } catch (e) { next(e); }
});

router.post('/:id([0-9a-f-]{36})/publish', authenticate, enforceOutletScope, validate(publishRosterSchema), async (req, res, next) => {
  try {
    const outletId = req.body.outlet_id || req.user.outlet_id;
    const result = await svc.publishRoster(req.params.id, outletId);
    sendSuccess(res, result, 'Roster published');
  } catch (e) { next(e); }
});

router.delete('/:id([0-9a-f-]{36})', authenticate, enforceOutletScope, async (req, res, next) => {
  try {
    const outletId = req.query.outlet_id || req.user.outlet_id;
    await svc.deleteRoster(req.params.id, outletId);
    sendSuccess(res, null, 'Roster deleted');
  } catch (e) { next(e); }
});

// ── Assignments ──────────────────────────────────────────────────────────
router.post('/:id([0-9a-f-]{36})/assignments', authenticate, enforceOutletScope, hasPermission('MANAGE_STAFF'), validate(addAssignmentSchema), async (req, res, next) => {
  try {
    // Pass req.user so the service can assert the roster's outlet is in the caller's tenant (blocks cross-tenant IDOR).
    const result = await svc.addAssignment(req.params.id, req.body, req.user);
    sendSuccess(res, result, 'Assignment added');
  } catch (e) { next(e); }
});

router.patch('/assignments/:assignmentId', authenticate, enforceOutletScope, hasPermission('MANAGE_STAFF'), validate(updateAssignmentSchema), async (req, res, next) => {
  try {
    const result = await svc.updateAssignment(req.params.assignmentId, req.body, req.user);
    sendSuccess(res, result, 'Assignment updated');
  } catch (e) { next(e); }
});

router.delete('/assignments/:assignmentId', authenticate, enforceOutletScope, hasPermission('MANAGE_STAFF'), async (req, res, next) => {
  try {
    await svc.deleteAssignment(req.params.assignmentId, req.user);
    sendSuccess(res, null, 'Assignment removed');
  } catch (e) { next(e); }
});

// ── Availability ─────────────────────────────────────────────────────────
router.post('/staff/:staffId/availability', authenticate, enforceOutletScope, hasPermission('MANAGE_STAFF'), validate(setAvailabilitySchema), async (req, res, next) => {
  try {
    const result = await svc.setAvailability(req.params.staffId, req.body, req.user);
    sendSuccess(res, result, 'Availability updated');
  } catch (e) { next(e); }
});

router.get('/staff/:staffId/availability', authenticate, enforceOutletScope, async (req, res, next) => {
  try {
    const result = await svc.getAvailability(req.params.staffId);
    sendSuccess(res, result, 'Availability retrieved');
  } catch (e) { next(e); }
});

router.get('/available-staff', authenticate, enforceOutletScope, async (req, res, next) => {
  try {
    const outletId = req.query.outlet_id || req.user.outlet_id;
    const result = await svc.getAvailableStaff(outletId, req.query.date);
    sendSuccess(res, result, 'Available staff retrieved');
  } catch (e) { next(e); }
});

// ── Certifications ───────────────────────────────────────────────────────
router.post('/certifications', authenticate, enforceOutletScope, hasPermission('MANAGE_STAFF'), validate(addCertificationSchema), async (req, res, next) => {
  try {
    const outletId = req.body.outlet_id || req.user.outlet_id;
    // Pass req.user so the service asserts the target outlet is in the caller's tenant.
    const result = await svc.addCertification(outletId, req.body.staff_id, req.body, req.user);
    sendSuccess(res, result, 'Certification added');
  } catch (e) { next(e); }
});

router.get('/certifications', authenticate, enforceOutletScope, async (req, res, next) => {
  try {
    const outletId = req.query.outlet_id || req.user.outlet_id;
    const result = await svc.getAllOutletCertifications(outletId);
    sendSuccess(res, result, 'Certifications retrieved');
  } catch (e) { next(e); }
});

router.get('/certifications/expiring', authenticate, enforceOutletScope, async (req, res, next) => {
  try {
    const outletId = req.query.outlet_id || req.user.outlet_id;
    const days = parseInt(req.query.within_days) || 30;
    const result = await svc.getExpiringCertifications(outletId, days);
    sendSuccess(res, result, 'Expiring certifications retrieved');
  } catch (e) { next(e); }
});

router.get('/staff/:staffId/certifications', authenticate, enforceOutletScope, async (req, res, next) => {
  try {
    const result = await svc.getCertifications(req.params.staffId);
    sendSuccess(res, result, 'Staff certifications retrieved');
  } catch (e) { next(e); }
});

router.patch('/certifications/:id', authenticate, enforceOutletScope, hasPermission('MANAGE_STAFF'), validate(updateCertificationSchema), async (req, res, next) => {
  try {
    const result = await svc.updateCertification(req.params.id, req.body, req.user);
    sendSuccess(res, result, 'Certification updated');
  } catch (e) { next(e); }
});

module.exports = router;
