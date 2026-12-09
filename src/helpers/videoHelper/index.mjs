import "dotenv/config";
import { firstValueFrom } from 'rxjs';

const { env } = process;

export async function recordVideoFromCamera(camera, videoFileName, recordingDurationSec) {
    const liveCall = await camera.streamVideo({
        input: [
            '-fflags', '+genpts+discardcorrupt',
            '-err_detect', 'ignore_err',
            '-reorder_queue_size', '2048',
            '-buffer_size', '8388608',
            '-max_delay', '10000000'
        ],
        output: [
            '-c:v', 'copy',
            '-c:a', 'aac',
            '-b:a', '64k',
            '-t', recordingDurationSec.toString(),
            `${env.APP_RECORDING_FOLDER}/${videoFileName}`
        ]
    });
    await firstValueFrom(liveCall.onCallEnded);
}