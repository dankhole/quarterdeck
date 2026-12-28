import { MOBILE_TASK_PAGE_SIZE } from "./mobile-protocol.js";

export const mobileTaskPageHtml = `<nav id="task-pages" aria-label="Project task pages" hidden>
  <button type="button" id="previous-tasks">Previous</button>
  <span id="task-page-status" role="status"></span>
  <button type="button" id="next-tasks">Next</button>
</nav>`;

/** Installed inside the phone UI closure. A page replaces discovery rows, never a command baseline. */
export function buildMobileTaskPageJs(): string {
	return `
    const pageSize = ${MOBILE_TASK_PAGE_SIZE};
    const taskPages = byId('task-pages');
    const previousTasks = byId('previous-tasks'), nextTasks = byId('next-tasks');
    const pageStatus = byId('task-page-status');
    const largeProjectNotice = 'Large project · Read-only. Use the desktop for actions.';
    const pageUnsupportedNotice = 'Project too large. Update Quarterdeck or choose another project.';
    const projectRejectedNotice = 'Could not load project tasks. Choose another project or wait for a refresh.';
    let pageUnsupported = false;
    let pageNavigation = null;
    function pageLoading() { return pageNavigation?.epoch === epoch; }
    function projectRows(view) { return view?.kind === 'taskPage' ? view.rows : snapshotTasks(view); }
    function exactTask(view, target) {
      const matches = task => task && taskId(task) === taskId(target) && taskCreatedAt(task) === taskCreatedAt(target);
      if (view?.kind === 'taskPage') return matches(view.focusedTask) ? view.focusedTask : null;
      return snapshotTasks(view).find(matches);
    }
    function validDiscoveryRow(task) {
      return record(task) && typeof task.taskId === 'string' && !!task.taskId && Number.isSafeInteger(task.taskCreatedAt) && task.taskCreatedAt >= 0 &&
        typeof task.title === 'string' && ['in_progress', 'review'].includes(task.columnId) &&
        ['none', 'running', 'review', 'needs_input', 'error'].includes(task.state) &&
        (task.indicator === null || Object.hasOwn(PHONE_BADGES, task.indicator));
    }
    function snapshotTooLarge(error) {
      return error.status === 413 || (error.body?.kind === 'error' && error.body.code === 'too_large');
    }
    // Legacy gateways use a generic 409 for rejected projections. It proves neither
    // that the project is oversized nor that the authenticated connection failed.
    function projectReadRejected(error) { return error.status === 409 && error.body?.kind !== 'error'; }
    function pageFor(target) {
      if (!matchesProjectResponse(currentSnapshot, 'taskPage', target.id, target.token)) return 0;
      // Hints queued behind Next/Previous must refresh the destination, not the still-visible page.
      return pageLoading() ? pageNavigation.page : currentSnapshot.page;
    }
    async function readTaskPage(target, captured, focus, page) {
      // The separate read is the capability probe. Older phones never receive a new
      // response kind; older desktops can reject it without affecting the grant.
      if (pageUnsupported) throw Object.assign(new Error(pageUnsupportedNotice), { pageUnsupported:true });
      const payload = { kind:'taskPage', projectId:target.id, projectToken:target.token, page };
      if (focus) payload.focus = { taskId:taskId(focus), taskCreatedAt:taskCreatedAt(focus) };
      let body;
      try { ({ body } = await request('/mobile', payload, captured)); }
      catch (error) {
        if (focus && error.body?.kind === 'error' && error.body.code === 'task_changed') error.focusChanged = true;
        if (sameScope(captured) && !pairingEnded(error) && activityUnsupported(error)) {
          pageUnsupported = true; error.pageUnsupported = true;
        }
        throw error;
      }
      if (!matchesProjectResponse(body, 'taskPage', target.id, target.token) || !Number.isSafeInteger(body.revision) || body.revision < 0 ||
          !Number.isSafeInteger(body.total) || body.total < 0 || body.page !== Math.min(page, Math.max(0, Math.ceil(body.total / pageSize) - 1)) ||
          !Array.isArray(body.rows) || body.rows.length !== Math.min(pageSize, body.total - body.page * pageSize) ||
          !body.rows.every(validDiscoveryRow) || (focus ? !validDiscoveryRow(exactTask(body, focus)) : body.focusedTask !== undefined)) throw unexpectedResponse();
      return body;
    }
    async function readProjectView(target, captured, focus, page = null) {
      if (page === null) {
        try {
          const { body } = await request('/mobile', { kind:'snapshot', projectId:target.id, projectToken:target.token }, captured);
          if (!matchesProjectResponse(body, 'snapshot', target.id, target.token) || !Array.isArray(body.tasks)) throw unexpectedResponse();
          return body;
        } catch (error) {
          if (pairingEnded(error) || !sameScope(captured) || !snapshotTooLarge(error)) throw error;
        }
      }
      return await readTaskPage(target, captured, focus, page ?? pageFor(target));
    }
    function renderPageControls(view) {
      taskPages.hidden = !!projectReadNotice || view?.kind !== 'taskPage';
      if (taskPages.hidden) return;
      const start = view.page * pageSize, end = start + view.rows.length;
      pageStatus.textContent = (end ? (start + 1) + '–' + end + ' of ' + view.total + ' · ' : '') + 'Read-only';
      previousTasks.disabled = pageLoading() || !start;
      nextTasks.disabled = pageLoading() || end >= view.total;
    }
    async function changeTaskPage(delta) {
      if (pageLoading() || selectedTask || activityOpening || !projectReadable() || board.hidden || currentSnapshot?.kind !== 'taskPage') return;
      const page = currentSnapshot.page + delta;
      if (page < 0 || page * pageSize >= currentSnapshot.total) return;
      const navigation = { epoch, page };
      pageNavigation = navigation;
      renderPageControls(currentSnapshot);
      try {
        if (await loadSnapshot(currentProject.id, true, page) && sameScope(navigation.epoch)) board.scrollTop = 0;
      } finally {
        if (pageNavigation === navigation) { pageNavigation = null; renderPageControls(currentSnapshot); }
      }
    }
    previousTasks.onclick = () => changeTaskPage(-1);
    nextTasks.onclick = () => changeTaskPage(1);
`;
}
