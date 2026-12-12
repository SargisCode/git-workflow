export class ApiError extends Error {
  constructor({ message, hint = null, problems = [] }) {
    super(message);
    this.hint = hint;
    this.problems = problems;
  }
}

export async function call(method, args) {
  const response = await window.gitWorkflow.invoke(method, args);
  if (!response.ok) throw new ApiError(response.error);
  return response.value;
}
