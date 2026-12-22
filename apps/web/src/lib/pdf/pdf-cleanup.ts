type Destroyable = { destroy: () => Promise<void> };

export const destroyPDFDocument = async (data: {
  loadingTask: Destroyable;
  attachmentLoadingTasks: Destroyable[];
}) => {
  await Promise.all([
    data.loadingTask.destroy(),
    // oxlint requires promise-returning functions to be async (promise-function-async).

    ...data.attachmentLoadingTasks.map(async (task) => await task.destroy()),
  ]);
};
