// The thread one push/fold decision of an analysis is solved in (#545): the lab's push/fold thread (tools/pushfold-lab-worker.js
// servePushFoldLab), given the analysis' job in the place of the page's. It is started with a mark of its own: with the
// lab's (`pushFoldLab`) the module it imports would serve the same port a second time.
import { parentPort, workerData } from 'node:worker_threads';
import { createPushFoldAnalysisJob } from '../training/solver/analysis-pushfold.js';
import { servePushFoldLab } from './pushfold-lab-worker.js';

if (workerData?.labAnalysis === true && parentPort) servePushFoldLab({ makeJob: createPushFoldAnalysisJob });
