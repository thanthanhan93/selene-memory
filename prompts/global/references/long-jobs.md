# Long jobs

Read before starting a job that runs over about 10 minutes or has unknown length.

## Before the start

- Check the job's config, inputs and device against the owner's request.
- Run a few units end to end and check their output.
- Make the job resumable, and start it detached.
- On a shared host, use only the devices the owner names; with none named, take only the devices you need with enough free memory, and state which you took.
- Judge a device busy only by measured use; when devices are busy, wait instead of asking.
- Run paid compute only within a spend cap the owner sets; ask once if none is set.
  Copy its outputs to the owner's disk, stop the compute, and confirm it stopped.
