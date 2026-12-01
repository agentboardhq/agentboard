import type { BoardReference } from './api'
import type { Api } from './api'
export const issueStatuses = ['reported','triaged','investigating','resolved','verified','declined','duplicate'] as const
export const issueSeverities = ['low','medium','high','critical'] as const
export type IssueStatus = typeof issueStatuses[number]
export type Issue = {
 id:number; project:string; title:string; description:string; reproductionSteps:string|null; expectedBehavior:string|null; actualBehavior:string|null
 severity:typeof issueSeverities[number]; status:IssueStatus; ownerId:string|null; resolutionNote:string|null; duplicateOfId:number|null
 version:number; createdBy:string; createdAt:string; updatedAt:string; resolvedAt:string|null; verifiedAt:string|null; canEdit:boolean; taskIds:number[]; milestoneIds:number[]
}
export type IssueEvent = {version:number;actor:string;kind:string;occurredAt:string;detail?:Record<string,unknown>}
export type IssuePage = {items:Issue[];hasMore:boolean;nextCursor:number|null;project?:string}
export type IssueDetail = { references?: BoardReference[];issue:Issue;events:IssueEvent[];historyLimit:number}
export function readIssues(api:Api, filters:Record<string,string|number|undefined>) {
 const query=new URLSearchParams({limit:'50'});for(const [key,value] of Object.entries(filters))if(value!==undefined&&value!=='')query.set(key,String(value))
 return api<IssuePage>('/issues?'+query)
}
