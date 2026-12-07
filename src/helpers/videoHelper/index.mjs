import "dotenv/config";
import { firstValueFrom } from 'rxjs';

const { env } = process;

export async function recordVideoFromCamera(camera, videoFileName, recordingDurationSec) {
    const liveCall = await camera.streamVideo({
        input: [
            '-reorder_queue_size', '1024',
            '-buffer_size', '4194304',
            '-max_delay', '5000000'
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