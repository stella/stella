import addAssignee from "@/api/handlers/tasks/assignees/add";
import moveAssignee from "@/api/handlers/tasks/assignees/move";
import removeAssignee from "@/api/handlers/tasks/assignees/remove";
import calendarTasks from "@/api/handlers/tasks/calendar/list";
import createTaskComment from "@/api/handlers/tasks/comments/create";
import deleteTaskComment from "@/api/handlers/tasks/comments/delete";
import listTaskComments from "@/api/handlers/tasks/comments/list";
import updateTaskComment from "@/api/handlers/tasks/comments/update";
import createTask from "@/api/handlers/tasks/create";
import deleteTask from "@/api/handlers/tasks/delete";
import createEntityLink from "@/api/handlers/tasks/entity-links/create";
import deleteEntityLink from "@/api/handlers/tasks/entity-links/delete";
import listEntityLinks from "@/api/handlers/tasks/entity-links/list";
import readTaskById from "@/api/handlers/tasks/get";
import listMyOpenTasks from "@/api/handlers/tasks/list";
import readTaskMuteState from "@/api/handlers/tasks/mute-state/get";
import updateTaskMuteState from "@/api/handlers/tasks/mute-state/update";
import listTaskPeople from "@/api/handlers/tasks/people/list";
import updateTask from "@/api/handlers/tasks/update";
import { routes } from "@/api/http/route";

export const tasksRoute = routes(
  {
    "/": { PUT: createTask, PATCH: updateTask },
    "/calendar": { POST: calendarTasks },
    "/:taskId": { GET: readTaskById, DELETE: deleteTask },
    "/assignees": { POST: addAssignee, DELETE: removeAssignee },
    "/assignees/move": { POST: moveAssignee },
    "/links": { POST: createEntityLink, DELETE: deleteEntityLink },
    "/:taskId/links": { GET: listEntityLinks },
    "/people": { GET: listTaskPeople },
    "/:taskId/mute-state": {
      GET: readTaskMuteState,
      PATCH: updateTaskMuteState,
    },
    "/:taskId/comments": { GET: listTaskComments, POST: createTaskComment },
    "/:taskId/comments/:commentId": {
      PATCH: updateTaskComment,
      DELETE: deleteTaskComment,
    },
  },
  { prefix: "/tasks/:workspaceId" },
);

// The caller's own open tasks across matters. A sibling of the matter routes
// above, whose prefix needs a workspace id.
export const myTasksRoute = routes(
  {
    "/": { GET: listMyOpenTasks },
  },
  { prefix: "/tasks" },
);
