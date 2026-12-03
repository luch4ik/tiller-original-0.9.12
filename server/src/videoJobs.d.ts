/** Defined in videoJobs.js so the private model broker can load it under plain
 * node; workspaceGeneration.ts re-exports it. */
export class GenerationError extends Error {
 readonly status: number;
 constructor(message:string,status?:number);
}
export class VideoJobs {
 constructor(file:string,url:string,key?:string,fetcher?:typeof fetch);
 start(body:{prompt:string;model:string}):Promise<{taskId:string;model:string}>;
 poll(id:string):Promise<{status:string;url?:string;b64_json?:string}>;
}
