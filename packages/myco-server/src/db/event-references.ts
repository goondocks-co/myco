
export const EVENT_REFERENCE_COLUMNS = 'project_id,event_id,session_id,kind,record_id,blob,output_blob';
export const eventReferenceUpdates = (preferExisting: boolean): string => ['record_id','blob','output_blob'].map(field=>
  `${field}=COALESCE(${preferExisting?`event_refs.${field},excluded.${field}`:`excluded.${field},event_refs.${field}`})`).join(',');
