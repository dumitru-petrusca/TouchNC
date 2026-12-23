/**
 * The one work offset TouchNC uses for everything ([D18]): every CAM program selects it ([R116])
 * and every zero TouchNC sets writes it ([R272]). Multi-offset (gang) machining is not supported
 * ([X9]).
 */
export const WORK_OFFSET = 'G54';
